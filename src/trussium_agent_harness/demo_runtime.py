"""Deterministic offline demo runtime for credential-free testing and E2E."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(slots=True)
class DemoRunResult:
    status: str
    steps: int
    final_answer: str
    events: list[dict[str, Any]]


class DemoRuntime:
    """Produces deterministic multi-step traces without external LLM calls."""

    def run(self, goal: str) -> DemoRunResult:
        lower = goal.lower()
        events = [
            {"type": "step_started", "step": 1, "message": "Analyzing goal"},
            {"type": "tool_call", "step": 1, "tool": "workspace.inspect", "arguments": {"goal": goal}},
        ]
        if "error" in lower or "fail" in lower:
            events.append({"type": "error", "step": 1, "message": "Simulated deterministic failure"})
            return DemoRunResult(
                status="error",
                steps=1,
                final_answer="Simulated deterministic failure.",
                events=events,
            )
        events.extend(
            [
                {"type": "tool_result", "step": 1, "output": "ok"},
                {"type": "step_started", "step": 2, "message": "Composing final response"},
                {"type": "completed", "step": 2},
            ]
        )
        return DemoRunResult(
            status="finished",
            steps=2,
            final_answer=f"[Demo] Completed: {goal.strip()}",
            events=events,
        )
