"""Core agent loop with cloud/local model routing, approvals, and MCP sandbox tools."""

from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from typing import Any

import httpx
from trussium_sdk import TrussiumClient

from trussium_agent_harness.config import HarnessConfig

SIDE_EFFECT_TOOLS = frozenset(
    {
        "write_file",
        "edit_file",
        "run_command",
        "browser_click",
        "browser_type",
        "desktop_click",
        "desktop_type",
        "desktop_hotkey",
        "desktop_scroll",
        "app_focus",
    }
)

DEFAULT_SYSTEM_PROMPT = (
    "You are Trussium Agent Harness, an autonomous coding and computer-use execution agent. "
    "Always use your provided tools (`run_command`, `write_file`, `read_file`, `edit_file`, "
    "`search_files`) to execute code and inspect files rather than inventing tools or replying "
    "with unexecuted code snippets. "
    "For example, to run or print something in Python, call `run_command` with `python3 -c '...'` "
    "(always use `python3`, not `python`)."
)

COMPACT_SYSTEM_PROMPT = (
    "You are Trussium Agent Harness. Use your provided tools (`run_command`, `read_file`, "
    "`write_file`, `edit_file`, `search_files`) when you need to inspect or modify the workspace."
)

CHAT_SYSTEM_PROMPT = "You are Trussium Agent Harness, a helpful AI assistant. Reply concisely."

_ACTION_OR_TOOL_KEYWORDS = (
    "file",
    "code",
    "run",
    "command",
    "git",
    "repo",
    "push",
    "pull",
    "commit",
    "branch",
    "test",
    "pytest",
    "build",
    "fix",
    "edit",
    "write",
    "read",
    "search",
    "find",
    "grep",
    "list",
    "check",
    "status",
    "install",
    "server",
    "port",
    "api",
    "error",
    "bug",
    "python",
    "print",
    "script",
    "shell",
    "bash",
    "directory",
    "folder",
    "/",
    ".py",
    ".ts",
    ".js",
    ".md",
    ".json",
)


def _reported_usage_count(
    completion: Mapping[str, Any], keys: tuple[str, ...], *, minimum: int
) -> int | None:
    usage = completion.get("usage")
    if not isinstance(usage, Mapping):
        return None
    counts: set[int] = set()
    for key in keys:
        if key not in usage:
            continue
        value = usage[key]
        if not isinstance(value, int) or isinstance(value, bool) or value < minimum:
            return None
        counts.add(value)
    return next(iter(counts)) if len(counts) == 1 else None


def _reported_input_tokens(completion: Mapping[str, Any]) -> int | None:
    """Use a completed call's usage only; some providers encode missing usage as zero."""
    return _reported_usage_count(completion, ("input_tokens", "prompt_tokens"), minimum=1)


def _request_not_dispatched(error: Exception) -> bool:
    """The SDK preserves the httpx error as the direct cause of its wrapper."""
    cause = error.__cause__ if type(error) is RuntimeError else error
    # The connection is not established or allocated yet. A read/write timeout,
    # generic connection error, HTTP status, and arbitrary codes are not equivalent.
    if isinstance(cause, (httpx.PoolTimeout, httpx.ConnectTimeout)):
        return True
    # Gemini and other upstream providers can briefly return gateway/service
    # failures after a tool call. Retry once before surfacing a run error.
    return isinstance(cause, httpx.HTTPStatusError) and cause.response.status_code in (502, 503, 504)


def _request_unauthorized(error: Exception) -> bool:
    """Identify an expired or invalid bearer token without exposing response data."""
    cause = error.__cause__ if type(error) is RuntimeError else error
    return isinstance(cause, httpx.HTTPStatusError) and cause.response.status_code in (401, 403)


def _request_quota_exhausted(error: Exception) -> bool:
    """Identify provider rate/quota responses without exposing provider payloads."""
    cause = error.__cause__ if type(error) is RuntimeError else error
    if not isinstance(cause, httpx.HTTPStatusError):
        return False
    if cause.response.status_code == 429:
        return True
    return any(term in cause.response.text.lower() for term in ("quota", "rate limit", "resource exhausted"))


def _request_provider_unavailable(error: Exception) -> bool:
    """Identify an upstream provider outage without exposing remote payloads."""
    cause = error.__cause__ if type(error) is RuntimeError else error
    return isinstance(cause, httpx.HTTPStatusError) and cause.response.status_code in (502, 503, 504)


class ModelCompletionError(RuntimeError):
    """Safe to display through the run error event; do not include remote details."""

    def __init__(self, code: str) -> None:
        self.code = code
        messages = {
            "not_dispatched": "The Harness could not send the model request.",
            "unauthorized": "Cloud authentication expired or was rejected. Sign in again in Settings → Account.",
            "quota": "Provider quota reached. Wait for the provider limit to reset or choose another configured model.",
            "provider_unavailable": "The model provider is temporarily unavailable. Retry this run or choose another configured model.",
            "unconfirmed": "The model request failed before a confirmed response. Check the selected model, provider credentials, and runtime connection.",
            "invalid_response": "The model returned an unusable response.",
        }
        super().__init__(messages[code])


class _CancelledBeforeModelCall(Exception):
    """The run was cancelled before another model request could be sent."""


def _is_chat_only_goal(goal: str) -> bool:
    text = goal.strip().lower()
    if not text or len(text) > 80:
        return False
    return not (
        any(kw in text for kw in _UI_KEYWORDS) or any(kw in text for kw in _ACTION_OR_TOOL_KEYWORDS)
    )


def _extract_inline_tool_calls(text: str, allowed_names: set[str]) -> list[dict[str, Any]]:
    """Parse inline JSON tool calls like ```json {"name": ..., "arguments": ...} ```."""
    if '"name"' not in text:
        return []
    calls: list[dict[str, Any]] = []
    for match in re.finditer(r"\{[^{}]*\"name\"\s*:\s*\"([^\"]+)\"[^{}]*\}", text, re.DOTALL):
        # Try expanding to balanced braces from match.start()
        start = match.start()
        depth = 0
        end = -1
        for idx in range(start, len(text)):
            ch = text[idx]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    end = idx + 1
                    break
        if end == -1:
            continue
        try:
            obj = json.loads(text[start:end])
        except json.JSONDecodeError:
            continue
        if isinstance(obj, dict):
            name = str(obj.get("name", ""))
            args = obj.get("arguments")
            if name in allowed_names and isinstance(args, dict):
                calls.append({"id": f"inline-{len(calls) + 1}", "name": name, "arguments": args})
    return calls


def _is_raw_advertised_tool_request(text: str, allowed_names: set[str]) -> bool:
    """Recognize clear tool-shaped text for correction, not execution."""
    if not allowed_names:
        return False
    candidate = text.strip()
    if candidate.startswith("```"):
        lines = candidate.splitlines()
        if (
            len(lines) < 3
            or lines[0].strip().lower() not in {"```json", "```"}
            or lines[-1].strip() != "```"
        ):
            return False
        candidate = "\n".join(lines[1:-1]).strip()
    if not candidate.startswith("{"):
        return False
    try:
        value = json.loads(candidate)
    except (ValueError, RecursionError):
        return False
    if not isinstance(value, dict) or value.keys() != {"name", "arguments"}:
        return False
    name = value["name"]
    return isinstance(name, str) and name in allowed_names and isinstance(value["arguments"], dict)


def _supports_reasoning(model: str) -> bool:
    low = model.strip().lower()
    return any(
        low.startswith(prefix)
        for prefix in (
            "gpt-6",
            "gpt-5",
            "o3",
            "o4",
            "gemini-4-neon",
            "gemini-4-carbon",
            "gemini-3.5-flash-lite",
            "gemini-3.8-flash",
            "gemini-3.5-pro",
            "claude-sonnet-5",
            "claude-opus-4",
        )
    )


def _is_compact_model(model: str) -> bool:
    low = model.strip().lower()
    if not low or low == "auto":
        return False
    if low.startswith("hf.co/"):
        return True
    return bool(
        ":" in low
        and any(
            tag in low for tag in (":1b", ":1.5b", ":1.7b", ":3b", ":4b", ":7b", ":8b", "bonsai")
        )
    )


CODING_TOOLS = frozenset(
    {
        "read_file",
        "write_file",
        "edit_file",
        "search_files",
        "run_command",
    }
)

_UI_KEYWORDS = (
    "browser",
    "web",
    "url",
    "http",
    "page",
    "click",
    "screenshot",
    "desktop",
    "window",
    "screen",
    "app ",
)


@dataclass(frozen=True)
class AgentRunResult:
    """Outcome of a bounded agent run."""

    status: str
    steps: int
    final_answer: str


class MCPSandboxClient:
    """Minimal JSON-RPC 2.0 client for trussium-mcp-sandbox."""

    def __init__(
        self,
        endpoint: str,
        bearer_token: str,
        *,
        http_client: httpx.Client | None = None,
    ) -> None:
        self._endpoint = endpoint
        self._headers = {
            "Authorization": f"Bearer {bearer_token}",
            "Content-Type": "application/json",
        }
        self._client = http_client or httpx.Client(timeout=30.0)
        self._owns_client = http_client is None
        self._seq = 0

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def list_tools(self) -> list[dict[str, Any]]:
        data = self._rpc("tools/list", {})
        tools = data.get("tools", [])
        return [
            {
                "name": str(t["name"]),
                "description": str(t.get("description", "")),
                "parameters": dict(t.get("inputSchema", {"type": "object", "properties": {}})),
            }
            for t in tools
        ]

    def call_tool(self, name: str, arguments: Mapping[str, Any]) -> dict[str, Any]:
        return self._rpc("tools/call", {"name": name, "arguments": dict(arguments)})

    def _rpc(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        self._seq += 1
        response = self._client.post(
            self._endpoint,
            headers=self._headers,
            json={"jsonrpc": "2.0", "id": self._seq, "method": method, "params": params},
        )
        response.raise_for_status()
        body = response.json()
        if "error" in body:
            raise RuntimeError(f"MCP error: {body['error']}")
        result = body.get("result")
        if not isinstance(result, dict):
            raise TypeError("MCP returned invalid result")
        return result


DELEGATE_SUBAGENT_TOOL: dict[str, Any] = {
    "name": "delegate_subagent",
    "description": (
        "Delegate a focused subtask to a specialized subagent (coding, browser, or vision) "
        "with its own isolated context and model. Multiple delegate_subagent calls in one "
        "turn execute concurrently."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "role": {"type": "string", "enum": ["coding", "browser", "vision"]},
            "goal": {"type": "string"},
            "model": {"type": "string"},
            "max_steps": {"type": "integer", "minimum": 1, "maximum": 20},
            "allowed_tools": {"type": "array", "items": {"type": "string"}},
        },
        "required": ["role", "goal"],
    },
}


class AgentHarness:
    """Autonomous plan-act-observe loop on top of Trussium and trussium-mcp-sandbox."""

    def __init__(
        self,
        config: HarnessConfig,
        *,
        trussium_client: TrussiumClient | None = None,
        sandbox_client: MCPSandboxClient | None = None,
        approval_prompt: Callable[[str, Mapping[str, Any]], bool] | None = None,
        on_event: Callable[[dict[str, Any]], None] | None = None,
        wait_if_paused: Callable[[], None] | None = None,
        subagent_id: str | None = None,
        forced_role: str | None = None,
        allow_subagents: bool = True,
        allowed_tools: frozenset[str] | None = None,
        is_cancelled: Callable[[], bool] | None = None,
    ) -> None:
        self._config = config
        if trussium_client is not None:
            self._trussium = trussium_client
            self._owns_trussium = False
        else:
            timeout_seconds = float(os.environ.get("TRUSSIUM_TIMEOUT_SECONDS", "180.0"))
            headers = (
                {"Authorization": f"Bearer {config.trussium_api_key}"}
                if config.trussium_api_key
                else {}
            )
            self._trussium = TrussiumClient(
                config.trussium_url,
                http_client=httpx.Client(
                    base_url=config.trussium_url.rstrip("/"),
                    headers=headers,
                    timeout=timeout_seconds,
                ),
            )
            self._owns_trussium = True
        self._sandbox = sandbox_client or MCPSandboxClient(
            config.mcp_sandbox_url,
            config.mcp_sandbox_token,
        )
        self._owns_sandbox = sandbox_client is None
        self._approval_prompt = approval_prompt or self._default_prompt
        self._on_event = on_event
        self._emit_lock = threading.Lock()
        self._wait_if_paused = wait_if_paused
        self._subagent_id = subagent_id
        self._forced_role = forced_role
        self._allow_subagents = allow_subagents
        self._allowed_tools = allowed_tools
        self._is_cancelled = is_cancelled
        self._subagent_cancel_checker: Callable[[str], bool] | None = None

    def set_subagent_cancel_checker(self, checker: Callable[[str], bool] | None) -> None:
        self._subagent_cancel_checker = checker

    def set_cancel_checker(self, checker: Callable[[], bool] | None) -> None:
        self._is_cancelled = checker

    def set_pause_hook(self, wait_if_paused: Callable[[], None] | None) -> None:
        self._wait_if_paused = wait_if_paused

    def _emit(self, event: dict[str, Any]) -> None:
        if self._on_event is not None:
            payload = dict(event)
            if self._subagent_id is not None and "subagent_id" not in payload:
                payload["subagent_id"] = self._subagent_id
            with self._emit_lock:
                self._on_event(payload)

    def _resolve_model_for_agent(self, agent: str) -> str:
        configured = (
            self._config.vision_model if agent == "vision" else self._config.coding_model
        ).strip()
        if configured and configured.lower() != "auto":
            return configured
        available = [m for m in self._config.available_models if m and m.lower() != "auto"]
        if agent in {"vision", "browser"}:
            for candidate in available:
                if candidate.lower().startswith(("gemini-", "gpt-4o", "gpt-4.1")):
                    return candidate
            for candidate in available:
                if "vl" in candidate.lower():
                    return candidate
        else:
            for candidate in available:
                lower = candidate.lower()
                if any(
                    tok in lower
                    for tok in ("coder", "qwen", "deepseek", "llama", "gemini-", "gpt-")
                ):
                    return candidate
        if available:
            return available[0]
        if self._config.fallback_model.strip():
            return self._config.fallback_model.strip()
        return "gpt-4.1-mini"

    def _wait_for_model_retry(self, attempt_index: int) -> None:
        # Preserve the existing exponential backoff; the cap permits only its 1 s base.
        delay = min(4.0, float(2**attempt_index))
        if self._is_cancelled is None:
            time.sleep(delay)
            return
        deadline = time.monotonic() + delay
        while not self._is_cancelled():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            time.sleep(min(0.05, remaining))
        raise _CancelledBeforeModelCall

    def _complete_model_step(
        self,
        *,
        step: int,
        logical_step: int,
        agent: str,
        model: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        correcting_format: bool,
    ) -> tuple[dict[str, Any], int]:
        # This budget covers only Harness -> SDK calls, not downstream retries.
        # Catalog names do not attest modality or tool support, so the legacy
        # contract cannot safely select another model on a failed or invalid reply.
        payload: dict[str, Any] = {"model": model, "messages": messages}
        if self._config.max_tokens is not None:
            # Trussium's provider-neutral contract names this field
            # max_output_tokens; sending OpenAI's legacy max_tokens causes a
            # 422 before the provider is reached.
            payload["max_output_tokens"] = self._config.max_tokens
        if tools:
            payload["tools"] = tools
        if self._config.reasoning_effort != "auto" and _supports_reasoning(model):
            payload["reasoning_effort"] = self._config.reasoning_effort

        # Normal calls retain the existing two-attempt contract. Upstream
        # 502/503/504 responses get a third attempt because provider capacity
        # outages commonly clear within the longer exponential backoff.
        for attempt in range(2 if correcting_format else 1, 4):
            if self._is_cancelled is not None and self._is_cancelled():
                raise _CancelledBeforeModelCall
            if correcting_format:
                phase = "format_correction"
            else:
                phase = "initial" if attempt == 1 else "pre_dispatch_retry"
            observation = {
                "type": "model_attempt",
                "step": step,
                "logical_step": logical_step,
                "agent": agent,
                "model": model,
                "attempt": attempt,
                "phase": phase,
            }
            try:
                completion = self._trussium.complete(payload)
            except Exception as error:
                not_dispatched = _request_not_dispatched(error)
                unauthorized = _request_unauthorized(error)
                quota = _request_quota_exhausted(error)
                unavailable = _request_provider_unavailable(error)
                self._emit(
                    {
                        **observation,
                        "outcome": "failed",
                        "usage_status": "unauthorized"
                        if unauthorized
                        else ("quota_exhausted" if quota else ("provider_unavailable" if unavailable else ("not_dispatched" if not_dispatched else "unknown"))),
                        "input_tokens": None,
                        "output_tokens": None,
                    }
                )
                if unauthorized:
                    raise ModelCompletionError("unauthorized") from error
                if quota:
                    raise ModelCompletionError("quota") from error
                if unavailable:
                    if attempt < 3:
                        self._wait_for_model_retry(attempt - 1)
                        continue
                    raise ModelCompletionError("provider_unavailable") from error
                if not not_dispatched or attempt == 2:
                    raise ModelCompletionError(
                        "not_dispatched" if not_dispatched else "unconfirmed"
                    ) from error
                self._wait_for_model_retry(attempt - 1)
                if self._wait_if_paused is not None:
                    self._wait_if_paused()
            else:
                input_tokens = _reported_input_tokens(completion)
                output_tokens = _reported_usage_count(
                    completion, ("output_tokens", "completion_tokens"), minimum=0
                )
                reported = input_tokens is not None and output_tokens is not None
                self._emit(
                    {
                        **observation,
                        "outcome": "response_received",
                        "usage_status": "reported" if reported else "unknown",
                        "input_tokens": input_tokens if reported else None,
                        "output_tokens": output_tokens if reported else None,
                    }
                )
                return completion, attempt
        raise AssertionError("model call budget exhausted without a result")

    def _cancelled_result(self, completed_steps: int) -> AgentRunResult:
        self._emit({"type": "cancelled", "step": completed_steps})
        return AgentRunResult(
            status="cancelled",
            steps=completed_steps,
            final_answer="Subagent cancelled." if self._forced_role else "Run cancelled.",
        )

    def close(self) -> None:
        if self._owns_trussium:
            self._trussium.close()
        if self._owns_sandbox:
            self._sandbox.close()

    def _run_subagent(
        self,
        *,
        step: int,
        role: str,
        goal: str,
        requested_model: str | None,
        max_steps: int | None = None,
        allowed_tools: Sequence[str] | None = None,
    ) -> dict[str, Any]:
        sub_id = f"sub-{uuid.uuid4().hex[:6]}"
        normalized_role = role if role in {"coding", "browser", "vision"} else "coding"
        sub_config = self._config
        if requested_model and requested_model.strip():
            model_val = requested_model.strip()
            sub_config = replace(sub_config, coding_model=model_val, vision_model=model_val)
        if max_steps is not None:
            bounded_steps = max(1, min(20, int(max_steps)))
            sub_config = replace(sub_config, max_steps=bounded_steps)
        scoped_tools = (
            frozenset(str(t) for t in allowed_tools if str(t).strip()) if allowed_tools else None
        )
        resolved_model = self._resolve_model_for_agent_with_config(sub_config, normalized_role)
        self._emit(
            {
                "type": "subagent_started",
                "step": step,
                "subagent_id": sub_id,
                "agent": normalized_role,
                "model": resolved_model,
                "goal": goal,
                "max_steps": sub_config.max_steps,
            }
        )
        cancel_checker = self._subagent_cancel_checker
        child = AgentHarness(
            sub_config,
            trussium_client=self._trussium,
            sandbox_client=self._sandbox,
            approval_prompt=self._approval_prompt,
            on_event=self._on_event,
            wait_if_paused=self._wait_if_paused,
            subagent_id=sub_id,
            forced_role=normalized_role,
            allow_subagents=False,
            allowed_tools=scoped_tools,
            is_cancelled=((lambda: cancel_checker(sub_id)) if cancel_checker is not None else None),
        )
        result = child.run(goal)
        self._emit(
            {
                "type": "subagent_completed",
                "step": step,
                "subagent_id": sub_id,
                "agent": normalized_role,
                "model": resolved_model,
                "status": result.status,
                "steps": result.steps,
            }
        )
        return {
            "subagent_id": sub_id,
            "role": normalized_role,
            "model": resolved_model,
            "status": result.status,
            "steps": result.steps,
            "final_answer": result.final_answer,
        }

    def _resolve_model_for_agent_with_config(self, cfg: HarnessConfig, agent: str) -> str:
        configured = (cfg.vision_model if agent == "vision" else cfg.coding_model).strip()
        if configured and configured.lower() != "auto":
            return configured
        available = [m for m in cfg.available_models if m and m.lower() != "auto"]
        if agent in {"vision", "browser"}:
            for candidate in available:
                if candidate.lower().startswith(("gemini-", "gpt-4o", "gpt-4.1")):
                    return candidate
            for candidate in available:
                if "vl" in candidate.lower():
                    return candidate
        else:
            for candidate in available:
                lower = candidate.lower()
                if any(
                    tok in lower
                    for tok in ("coder", "qwen", "deepseek", "llama", "gemini-", "gpt-")
                ):
                    return candidate
        if available:
            return available[0]
        if cfg.fallback_model.strip():
            return cfg.fallback_model.strip()
        return "gpt-4.1-mini"

    def run(
        self,
        goal: str,
        *,
        system_prompt: str | None = None,
        history: Sequence[Mapping[str, Any]] | None = None,
        attachments: Sequence[Mapping[str, Any]] | None = None,
    ) -> AgentRunResult:
        # Keep short conversational prompts on the provider's plain chat path.
        # Project memory may add a system prompt, but it must not turn a simple
        # greeting into an agent/tool invocation (local models such as Ollama
        # qwen3-vl reject that expanded payload).
        chat_only = (
            self._forced_role is None
            and self._allowed_tools is None
            and _is_chat_only_goal(goal)
        )
        initial_model = self._resolve_model_for_agent(
            self._forced_role if self._forced_role in {"coding", "browser", "vision"} else "coding"
        )
        compact_mode = _is_compact_model(initial_model)

        if chat_only:
            tools: list[dict[str, Any]] = []
            effective_system = CHAT_SYSTEM_PROMPT
        else:
            all_tools = self._sandbox.list_tools()
            tools = self._select_tools(all_tools, goal)
            if self._allowed_tools is not None:
                tools = [t for t in tools if str(t.get("name")) in self._allowed_tools]
            if self._allow_subagents and not compact_mode:
                tools = [*tools, DELEGATE_SUBAGENT_TOOL]
            if system_prompt is not None:
                effective_system = system_prompt
            elif compact_mode:
                effective_system = COMPACT_SYSTEM_PROMPT
            else:
                effective_system = DEFAULT_SYSTEM_PROMPT

        messages: list[dict[str, Any]] = []
        if effective_system:
            messages.append({"role": "system", "content": effective_system})
        if history:
            bounded_history = history[-6:] if compact_mode else history
            for entry in bounded_history:
                role = str(entry.get("role", "user"))
                content = str(entry.get("content", ""))
                if role in {"user", "assistant"} and content:
                    messages.append({"role": role, "content": content})
        attachment_items = list(attachments or ())
        if not attachment_items:
            messages.append({"role": "user", "content": goal})
        else:
            content_parts: list[dict[str, Any]] = [{"type": "text", "text": goal}]
            has_binary_attachment = False
            for item in attachment_items:
                name = str(item.get("name") or "attachment")
                if item.get("kind") == "text":
                    content_parts[0]["text"] += f"\n\n[Attached text file: {name}]\n{str(item.get('text') or '')[:200_000]}\n[/Attached text file]"
                else:
                    has_binary_attachment = True
                    media_type = str(item.get("media_type") or "application/octet-stream")
                    data = str(item.get("data") or "")
                    if media_type == "application/pdf":
                        content_parts.append({"type": "file", "file": {"filename": name, "file_data": f"data:{media_type};base64,{data}"}})
                    else:
                        content_parts.append({"type": "image", "data": data, "media_type": media_type})
                    content_parts[0]["text"] += f"\n\n[Attached file: {name}]"
            # Some provider adapters only preserve plain string content for
            # text-only requests. Keep text attachments in the prompt itself;
            # retain structured parts when a binary image/PDF is present.
            messages.append({
                "role": "user",
                "content": content_parts if has_binary_attachment else content_parts[0]["text"],
            })

        has_vision_context = self._forced_role == "vision"
        format_correction_used = False
        format_correction: tuple[int, str] | None = None
        model_context_limits = dict(self._config.model_context_limits)
        is_ui_goal = self._forced_role == "browser" or any(
            keyword in goal.lower() for keyword in _UI_KEYWORDS
        )
        for step in range(1, self._config.max_steps + 1):
            if self._is_cancelled is not None and self._is_cancelled():
                return self._cancelled_result(step - 1)
            if self._wait_if_paused is not None:
                self._wait_if_paused()
            agent = (
                self._forced_role
                if self._forced_role in {"coding", "browser", "vision"}
                else ("vision" if has_vision_context else ("browser" if is_ui_goal else "coding"))
            )
            correcting_format = format_correction is not None
            logical_step, model = format_correction or (step, self._resolve_model_for_agent(agent))
            format_correction = None
            self._emit({"type": "step_started", "step": step, "agent": agent, "model": model})
            try:
                completion, attempt = self._complete_model_step(
                    step=step,
                    logical_step=logical_step,
                    agent=agent,
                    model=model,
                    messages=messages,
                    tools=tools,
                    correcting_format=correcting_format,
                )
            except _CancelledBeforeModelCall:
                return self._cancelled_result(step - 1)
            choices = completion.get("choices")
            if not isinstance(choices, list) or not choices or not isinstance(choices[0], Mapping):
                raise ModelCompletionError("invalid_response")
            message = choices[0].get("message")
            if not isinstance(message, Mapping):
                raise ModelCompletionError("invalid_response")
            assistant_msg = dict(message)
            messages.append(assistant_msg)
            returned = completion.get("model")
            reported_model = returned if isinstance(returned, str) and returned.strip() else None
            self._emit(
                {
                    "type": "model_context",
                    "step": step,
                    "agent": agent,
                    "model": reported_model,
                    "context_limit": model_context_limits.get(reported_model)
                    if reported_model is not None
                    else None,
                    "input_tokens": _reported_input_tokens(completion),
                }
            )

            tool_calls = assistant_msg.get("tool_calls") or []
            if not tool_calls and tools:
                tool_calls = _extract_inline_tool_calls(
                    str(assistant_msg.get("content") or ""),
                    {str(t.get("name")) for t in tools},
                )
            if not tool_calls:
                answer = str(assistant_msg.get("content") or "")
                stripped = answer.strip()
                tool_names = {name for tool in tools if isinstance(name := tool.get("name"), str)}
                looks_like_raw_tool_json = _is_raw_advertised_tool_request(stripped, tool_names)
                if not stripped or looks_like_raw_tool_json:
                    if (
                        not format_correction_used
                        and attempt == 1
                        and step < self._config.max_steps
                    ):
                        format_correction_used = True
                        format_correction = (logical_step, model)
                        messages.append(
                            {
                                "role": "user",
                                "content": (
                                    "Use the supplied tool call interface, or return a non-empty "
                                    "answer in the requested format. Do not return raw tool JSON."
                                    if tools
                                    else "Return a concise, non-empty plain-text answer."
                                ),
                            }
                        )
                        continue
                    raise ModelCompletionError("invalid_response")
                self._emit(
                    {
                        "type": "completed",
                        "step": step,
                        "agent": agent,
                        "model": model,
                        "final_answer": answer,
                    }
                )
                return AgentRunResult(
                    status="completed",
                    steps=step,
                    final_answer=answer,
                )

            delegate_calls = [c for c in tool_calls if str(c.get("name")) == "delegate_subagent"]
            regular_calls = [c for c in tool_calls if str(c.get("name")) != "delegate_subagent"]

            if delegate_calls:
                with ThreadPoolExecutor(max_workers=min(4, len(delegate_calls))) as pool:
                    futures = [
                        (
                            str(call["id"]),
                            pool.submit(
                                self._run_subagent,
                                step=step,
                                role=str((call.get("arguments") or {}).get("role", "coding")),
                                goal=str((call.get("arguments") or {}).get("goal", "")),
                                requested_model=(
                                    str(call["arguments"]["model"])
                                    if isinstance(call.get("arguments"), Mapping)
                                    and call["arguments"].get("model")
                                    else None
                                ),
                                max_steps=(
                                    int(call["arguments"]["max_steps"])
                                    if isinstance(call.get("arguments"), Mapping)
                                    and call["arguments"].get("max_steps") is not None
                                    else None
                                ),
                                allowed_tools=(
                                    list(call["arguments"]["allowed_tools"])
                                    if isinstance(call.get("arguments"), Mapping)
                                    and isinstance(call["arguments"].get("allowed_tools"), list)
                                    else None
                                ),
                            ),
                        )
                        for call in delegate_calls
                    ]
                    for call_id, fut in futures:
                        sub_out = fut.result()
                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": call_id,
                                "content": json.dumps(sub_out),
                            }
                        )

            for call in regular_calls:
                tool_name = str(call["name"])
                call_id = str(call["id"])
                arguments = call.get("arguments") or {}

                if not self._is_approved(tool_name, arguments):
                    self._emit({"type": "tool_denied", "step": step, "tool": tool_name})
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": call_id,
                            "content": json.dumps({"error": "action_denied_by_policy"}),
                        }
                    )
                    continue

                tool_result = self._sandbox.call_tool(tool_name, arguments)
                structured = tool_result.get("structuredContent", {})
                tool_content, saw_image = self._format_tool_content(structured)
                if saw_image:
                    has_vision_context = True
                tool_agent = (
                    "browser"
                    if tool_name.startswith("browser_")
                    else ("vision" if saw_image else agent)
                )
                event_payload: dict[str, Any] = {
                    "type": "tool_executed",
                    "step": step,
                    "tool": tool_name,
                    "agent": tool_agent,
                    "model": model,
                    "arguments": dict(arguments),
                    "saw_image": saw_image,
                }
                if not saw_image and isinstance(tool_content, str):
                    event_payload["output"] = tool_content[:800]
                if isinstance(structured, Mapping) and isinstance(structured.get("url"), str):
                    event_payload["url"] = structured["url"]
                elif tool_name == "browser_navigate" and isinstance(arguments.get("url"), str):
                    event_payload["url"] = arguments["url"]
                if saw_image and isinstance(structured, Mapping):
                    event_payload["image_data"] = structured.get("data")
                    event_payload["image_media_type"] = structured.get("media_type")
                self._emit(event_payload)
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": call_id,
                        "content": tool_content,
                    }
                )

        self._emit({"type": "max_steps_reached", "step": self._config.max_steps})
        return AgentRunResult(
            status="max_steps_reached",
            steps=self._config.max_steps,
            final_answer="",
        )

    def _is_approved(self, tool_name: str, arguments: Mapping[str, Any]) -> bool:
        if tool_name not in SIDE_EFFECT_TOOLS:
            return True
        if self._config.approval_mode == "auto":
            return True
        if self._config.approval_mode == "deny_side_effects":
            return False
        return self._approval_prompt(tool_name, arguments)

    @staticmethod
    def _select_tools(all_tools: list[dict[str, Any]], goal: str) -> list[dict[str, Any]]:
        lowered = goal.lower()
        if any(keyword in lowered for keyword in _UI_KEYWORDS):
            return all_tools
        scoped = [tool for tool in all_tools if tool.get("name") in CODING_TOOLS]
        return scoped or all_tools

    @staticmethod
    def _default_prompt(tool_name: str, arguments: Mapping[str, Any]) -> bool:
        answer = input(f"Approve {tool_name}({json.dumps(dict(arguments))})? [y/N]: ")
        return answer.strip().lower() in {"y", "yes"}

    @staticmethod
    def _format_tool_content(structured: Any) -> tuple[str | list[dict[str, Any]], bool]:
        if (
            isinstance(structured, Mapping)
            and isinstance(structured.get("data"), str)
            and isinstance(structured.get("media_type"), str)
        ):
            return (
                [
                    {"type": "text", "text": f"Screenshot from {structured.get('url', 'browser')}"},
                    {
                        "type": "image",
                        "data": structured["data"],
                        "media_type": structured["media_type"],
                        "detail": "high",
                    },
                ],
                True,
            )
        return json.dumps(structured), False


def filter_switch_candidates(
    candidates: list[str],
    routing_profile: str = "balanced",
    allowed_models: list[str] | None = None,
) -> list[str]:
    """Filter model-switch candidates by routing_profile and allowed_models."""
    if routing_profile not in {"balanced", "pinned"}:
        raise ValueError(f"Unknown routing profile: {routing_profile}")
    eligible = list(candidates)
    if allowed_models is not None:
        allowed = set(allowed_models)
        eligible = [model for model in eligible if model in allowed]
    if routing_profile == "pinned":
        return eligible[:1]
    return eligible
