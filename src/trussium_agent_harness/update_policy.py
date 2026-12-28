"""Validation and scheduling helpers for signed fleet worker updates."""

from __future__ import annotations

from datetime import datetime, time
import math
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def normalize_update_policy(value: Any) -> dict[str, str | None]:
    """Validate a worker update policy and return its stable persisted form."""
    if not isinstance(value, dict):
        raise ValueError("Update policy must be an object.")
    mode = value.get("mode", "manual")
    if not isinstance(mode, str) or mode not in {"manual", "automatic", "maintenance_window"}:
        raise ValueError("Update policy mode must be manual, automatic, or maintenance_window.")
    if mode != "maintenance_window":
        return {"mode": mode, "timezone": None, "start": None, "end": None}
    timezone = value.get("timezone")
    start = value.get("start")
    end = value.get("end")
    if not isinstance(timezone, str) or len(timezone) > 128:
        raise ValueError("Maintenance windows require an IANA timezone.")
    try:
        ZoneInfo(timezone)
    except (ZoneInfoNotFoundError, ValueError) as exc:
        raise ValueError("Maintenance window timezone is not a recognized IANA timezone.") from exc
    for label, item in (("start", start), ("end", end)):
        if not isinstance(item, str):
            raise ValueError(f"Maintenance window {label} must use HH:MM.")
        try:
            time.fromisoformat(item)
        except ValueError as exc:
            raise ValueError(f"Maintenance window {label} must use HH:MM.") from exc
        if len(item) != 5 or item[2] != ":":
            raise ValueError(f"Maintenance window {label} must use HH:MM.")
    if start == end:
        raise ValueError("Maintenance window start and end must differ.")
    return {"mode": mode, "timezone": timezone, "start": start, "end": end}


def update_policy_is_due(policy: Any, now: datetime | None = None) -> bool:
    """Return whether automatic updates may start at the given time."""
    try:
        normalized = normalize_update_policy(policy)
    except ValueError:
        return False
    if normalized["mode"] == "automatic":
        return True
    if normalized["mode"] != "maintenance_window":
        return False
    try:
        local_now = (now or datetime.now()).astimezone(ZoneInfo(str(normalized["timezone"])))
        current = local_now.time().replace(tzinfo=None)
        start = time.fromisoformat(str(normalized["start"]))
        end = time.fromisoformat(str(normalized["end"]))
    except (ValueError, ZoneInfoNotFoundError):
        return False
    if start < end:
        return start <= current < end
    return current >= start or current < end

def update_attempt_is_pending(attempt: Any) -> bool:
    """Return true only for well-formed in-flight attempt records."""
    if not isinstance(attempt, dict):
        return False
    state = attempt.get("state")
    return isinstance(state, str) and state in ("starting", "queued")


def update_attempt_is_stale(
    attempt: Any,
    *,
    now_timestamp: float | None = None,
    timeout_seconds: float = 300,
) -> bool:
    """Return true when a persisted update attempt has no live worker update.

    Call this only after an authenticated worker status response reports no
    active update. Malformed timestamps are treated as stale so interrupted
    Harness state cannot permanently suppress future attempts.
    """
    if not update_attempt_is_pending(attempt):
        return False
    started_at = attempt.get("started_at")
    try:
        if not isinstance(started_at, str):
            return True
        normalized = started_at[:-1] + "+00:00" if started_at.endswith("Z") else started_at
        started = datetime.fromisoformat(normalized).timestamp()
    except (ValueError, OverflowError, OSError):
        return True
    current = now_timestamp if now_timestamp is not None else datetime.now().timestamp()
    return current >= started and current - started >= timeout_seconds


def update_policy_allows_attempt(
    policy: Any,
    *,
    online: bool,
    attempt: Any = None,
    now: datetime | None = None,
    now_timestamp: float | None = None,
) -> bool:
    """Fail closed for offline nodes, in-flight attempts, and active backoff."""
    if not online or not update_policy_is_due(policy, now):
        return False
    if isinstance(attempt, dict):
        state = attempt.get("state")
        if not isinstance(state, str) or state not in {
            "starting", "queued", "succeeded", "failed", "up_to_date"
        }:
            return False
        if state in {"starting", "queued"}:
            return False
        raw_next_check = attempt.get("next_check_at")
        if raw_next_check is None or isinstance(raw_next_check, bool):
            return False
        try:
            next_check = float(raw_next_check)
        except (TypeError, ValueError):
            return False
        if not math.isfinite(next_check):
            return False
        if next_check > (now_timestamp if now_timestamp is not None else datetime.now().timestamp()):
            return False
    return True
