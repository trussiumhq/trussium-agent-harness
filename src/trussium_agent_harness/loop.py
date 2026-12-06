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
        "browser_click_at",
        "browser_type",
        "browser_type_text",
        "browser_press_key",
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


def _reported_input_tokens(completion: Mapping[str, Any]) -> int | None:
    """Use a completed call's usage only; some providers encode missing usage as zero."""
    usage = completion.get("usage")
    if not isinstance(usage, Mapping):
        return None
    counts: set[int] = set()
    for key in ("input_tokens", "prompt_tokens"):
        if key not in usage:
            continue
        value = usage[key]
        if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
            return None
        counts.add(value)
    return next(iter(counts)) if len(counts) == 1 else None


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
            name = obj.get("name")
            args = obj.get("arguments")
            if isinstance(name, str) and name in allowed_names and isinstance(args, dict):
                calls.append({"id": f"inline-{len(calls) + 1}", "name": name, "arguments": args})
    return calls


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
        if not isinstance(tools, list):
            return []
        return [
            {
                "name": t["name"],
                "description": str(t.get("description", "")),
                "parameters": dict(t.get("inputSchema", {"type": "object", "properties": {}})),
            }
            for t in tools
            if isinstance(t, Mapping) and isinstance(t.get("name"), str)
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


DELEGATE_SUBAGENT_NAME = "delegate_subagent"
DELEGATE_SUBAGENT_TOOL: dict[str, Any] = {
    "name": DELEGATE_SUBAGENT_NAME,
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

    def _resolve_model_for_agent(self, agent: str, *, role_overrides: dict[str, str]) -> str:
        if agent in role_overrides:
            return role_overrides[agent]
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

    def _fallback_candidates(self, current_model: str) -> list[str]:
        candidates: list[str] = []
        explicit = self._config.fallback_model.strip()
        if explicit and explicit.lower() != "auto" and explicit != current_model:
            candidates.append(explicit)
        for candidate in self._config.available_models:
            if (
                candidate
                and candidate.lower() != "auto"
                and candidate != current_model
                and candidate not in candidates
            ):
                candidates.append(candidate)
        return candidates

    def _resolve_fallback_model(self, current_model: str) -> str | None:
        candidates = self._fallback_candidates(current_model)
        return candidates[0] if candidates else None

    def _complete_with_retries(
        self, payload: dict[str, Any], max_retries: int = 3
    ) -> dict[str, Any]:
        """Retry transient runtime errors up to max_retries times before falling back."""
        last_exc: Exception | None = None
        for attempt in range(max_retries + 1):
            try:
                result: dict[str, Any] = self._trussium.complete(payload)
                return result
            except Exception as exc:
                last_exc = exc
                msg = str(exc).lower()
                is_transient = any(
                    code in msg
                    for code in ("500", "502", "503", "429", "request failed", "timed out")
                )
                if not is_transient or attempt >= max_retries:
                    raise
                time.sleep(min(4.0, float(2**attempt)))
        assert last_exc is not None
        raise last_exc

    def _complete_with_fallback(
        self,
        *,
        step: int,
        agent: str,
        model: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]],
        role_overrides: dict[str, str],
    ) -> tuple[dict[str, Any], str]:
        payload: dict[str, Any] = {"model": model, "messages": messages}
        if tools:
            payload["tools"] = tools
        try:
            return self._complete_with_retries(payload), model
        except Exception as exc:  # noqa: BLE001
            last_exc: Exception = exc
            prev_model = model
            for fallback in self._fallback_candidates(model):
                role_overrides[agent] = fallback
                self._emit(
                    {
                        "type": "model_switched",
                        "step": step,
                        "agent": agent,
                        "from_model": prev_model,
                        "model": fallback,
                        "reason": str(last_exc),
                    }
                )
                try:
                    retry_payload: dict[str, Any] = {"model": fallback, "messages": messages}
                    if tools:
                        retry_payload["tools"] = tools
                    return self._trussium.complete(retry_payload), fallback
                except Exception as next_exc:  # noqa: BLE001
                    last_exc = next_exc
                    prev_model = fallback
            raise last_exc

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
        parent_tools: frozenset[str],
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
        # A run may narrow its child's scope; it cannot add tools it did not
        # advertise itself. An explicit empty list grants no sandbox tools.
        scoped_tools = (
            parent_tools if allowed_tools is None else parent_tools.intersection(allowed_tools)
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
    ) -> AgentRunResult:
        chat_only = (
            system_prompt is None
            and self._forced_role is None
            and self._allowed_tools is None
            and _is_chat_only_goal(goal)
        )
        initial_model = self._resolve_model_for_agent(
            self._forced_role if self._forced_role in {"coding", "browser", "vision"} else "coding",
            role_overrides={},
        )
        compact_mode = _is_compact_model(initial_model)

        known_tool_names = {DELEGATE_SUBAGENT_NAME}
        if chat_only:
            tools: list[dict[str, Any]] = []
            effective_system = CHAT_SYSTEM_PROMPT
        else:
            # A sandbox cannot advertise the internal delegation tool on the
            # harness's behalf.
            all_tools = [
                t
                for t in self._sandbox.list_tools()
                if isinstance(t.get("name"), str)
                and t["name"]
                and t["name"] == t["name"].strip()
                and t["name"] != DELEGATE_SUBAGENT_NAME
            ]
            known_tool_names.update(t["name"] for t in all_tools)
            tools = self._select_tools(all_tools, goal)
            if self._allowed_tools is not None:
                tools = [t for t in tools if t["name"] in self._allowed_tools]
            if (
                self._allow_subagents
                and not compact_mode
                and (self._allowed_tools is None or DELEGATE_SUBAGENT_NAME in self._allowed_tools)
            ):
                tools = [*tools, DELEGATE_SUBAGENT_TOOL]
            if system_prompt is not None:
                effective_system = system_prompt
            elif compact_mode:
                effective_system = COMPACT_SYSTEM_PROMPT
            else:
                effective_system = DEFAULT_SYSTEM_PROMPT

        # The exact run-specific advertised names are the dispatch boundary.
        # No case folding, trimming, or alias translation can widen it.
        effective_tool_names = frozenset(t["name"] for t in tools)
        delegatable_tool_names = effective_tool_names.difference({DELEGATE_SUBAGENT_NAME})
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
        messages.append({"role": "user", "content": goal})

        has_vision_context = self._forced_role == "vision"
        retried_tool_format = False
        switched_on_format_failure = False
        role_overrides: dict[str, str] = {}
        model_context_limits = dict(self._config.model_context_limits)
        is_ui_goal = self._forced_role == "browser" or any(
            keyword in goal.lower() for keyword in _UI_KEYWORDS
        )
        for step in range(1, self._config.max_steps + 1):
            if self._is_cancelled is not None and self._is_cancelled():
                self._emit({"type": "cancelled", "step": step - 1})
                return AgentRunResult(
                    status="cancelled",
                    steps=step - 1,
                    final_answer="Subagent cancelled." if self._forced_role else "Run cancelled.",
                )
            if self._wait_if_paused is not None:
                self._wait_if_paused()
            agent = (
                self._forced_role
                if self._forced_role in {"coding", "browser", "vision"}
                else ("vision" if has_vision_context else ("browser" if is_ui_goal else "coding"))
            )
            model = self._resolve_model_for_agent(agent, role_overrides=role_overrides)
            self._emit({"type": "step_started", "step": step, "agent": agent, "model": model})
            completion, model = self._complete_with_fallback(
                step=step,
                agent=agent,
                model=model,
                messages=messages,
                tools=tools,
                role_overrides=role_overrides,
            )
            choice = completion["choices"][0]
            assistant_msg = dict(choice["message"])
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

            raw_tool_calls = assistant_msg.get("tool_calls")
            tool_calls = raw_tool_calls if isinstance(raw_tool_calls, list) else []
            if not tool_calls and tools:
                tool_calls = _extract_inline_tool_calls(
                    str(assistant_msg.get("content") or ""), set(effective_tool_names)
                )
            if not tool_calls:
                answer = str(assistant_msg.get("content") or "")
                stripped = answer.strip()
                looks_like_raw_tool_json = (
                    stripped.startswith(("{", "```json")) and '"name"' in stripped
                )
                if not retried_tool_format and (not stripped or looks_like_raw_tool_json):
                    retried_tool_format = True
                    messages.append(
                        {
                            "role": "user",
                            "content": (
                                "Do not output raw JSON or an empty reply. Either invoke one of "
                                "your provided tools or return a concise plain-text answer."
                                if tools
                                else "Reply in plain text without invoking tools."
                            ),
                        }
                    )
                    continue
                if (
                    retried_tool_format
                    and not switched_on_format_failure
                    and (not stripped or looks_like_raw_tool_json)
                ):
                    fallback = self._resolve_fallback_model(model)
                    if fallback is not None:
                        switched_on_format_failure = True
                        role_overrides[agent] = fallback
                        self._emit(
                            {
                                "type": "model_switched",
                                "step": step,
                                "agent": agent,
                                "from_model": model,
                                "model": fallback,
                                "reason": "empty_or_invalid_tool_output",
                            }
                        )
                        continue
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

            delegate_calls: list[dict[str, Any]] = []
            regular_calls: list[dict[str, Any]] = []
            for call in tool_calls:
                call_id = call.get("id") if isinstance(call, Mapping) else None
                name = call.get("name") if isinstance(call, Mapping) else None
                arguments = call.get("arguments") if isinstance(call, Mapping) else None
                known_name = name if isinstance(name, str) and name in known_tool_names else None

                reason: str | None = None
                message = ""
                if not isinstance(call_id, str) or not call_id:
                    reason = "tool_request_invalid"
                    message = "The tool request could not be identified."
                elif known_name is None:
                    reason = "tool_not_recognized"
                    message = "The requested tool is not recognized for this run."
                elif known_name not in effective_tool_names:
                    reason = "tool_outside_scope"
                    message = "This tool is not available in the current run or role."
                elif arguments is not None and not isinstance(arguments, Mapping):
                    reason = "tool_request_invalid"
                    message = "The tool request was not formatted correctly."
                else:
                    args = dict(arguments or {})
                    if known_name == DELEGATE_SUBAGENT_NAME:
                        requested_tools = args.get("allowed_tools")
                        requested_steps = args.get("max_steps")
                        if (
                            "allowed_tools" in args
                            and (
                                not isinstance(requested_tools, list)
                                or not all(isinstance(item, str) for item in requested_tools)
                            )
                        ) or (
                            requested_steps is not None
                            and (
                                not isinstance(requested_steps, int)
                                or isinstance(requested_steps, bool)
                            )
                        ):
                            reason = "tool_request_invalid"
                            message = "The delegated scope or step budget is not valid."
                        else:
                            delegate_calls.append({"id": call_id, "arguments": args})
                    else:
                        regular_calls.append({"id": call_id, "name": known_name, "arguments": args})

                if reason is None:
                    continue
                denied_message: dict[str, Any] = {
                    "type": "tool_denied",
                    "step": step,
                    "reason": reason,
                    "message": message,
                }
                if known_name is not None:
                    denied_message["tool"] = known_name
                self._emit(denied_message)
                if isinstance(call_id, str) and call_id:
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": call_id,
                            "content": json.dumps({"error": reason, "message": message}),
                        }
                    )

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
                                parent_tools=delegatable_tool_names,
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
        return scoped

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
