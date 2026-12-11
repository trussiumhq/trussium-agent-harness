"""Trace-contrastive post-run refinement inspired by Harness²."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(slots=True)
class RefinementProposal:
    lesson: str
    reason: str


def propose_from_trace(
    *,
    status: str,
    steps: int,
    final_answer: str,
    events: list[dict[str, Any]],
) -> RefinementProposal | None:
    """Propose a concrete harness lesson from an execution trace."""
    error_events = [e for e in events if e.get("type") == "error"]
    if status == "error" or error_events:
        msg = (error_events[-1].get("message") if error_events else final_answer) or "unknown error"
        if "401" in msg or "Unauthorized" in msg:
            return RefinementProposal(
                lesson="Verify cloud auth or MCP_SANDBOX_TOKEN before running hosted/sandbox tools.",
                reason="auth_failure",
            )
        if "Connection refused" in msg:
            return RefinementProposal(
                lesson="Ensure local runtime (9000) and MCP sandbox (8080) are running before local runs.",
                reason="connection_refused",
            )
        return RefinementProposal(
            lesson=f"Avoid repeating failure pattern: {str(msg)[:120]}",
            reason="run_error",
        )
    if steps >= 8:
        return RefinementProposal(
            lesson="Break multi-step tasks into smaller verified sub-steps to keep step count low.",
            reason="high_step_count",
        )
    return None


def compare_traces(
    baseline_events: list[dict[str, Any]],
    candidate_events: list[dict[str, Any]],
) -> bool:
    """Return True if candidate trace has fewer errors or fewer steps without new errors."""
    base_errs = sum(1 for e in baseline_events if e.get("type") == "error")
    cand_errs = sum(1 for e in candidate_events if e.get("type") == "error")
    if cand_errs < base_errs:
        return True
    if cand_errs > base_errs:
        return False
    return len(candidate_events) < len(baseline_events)
