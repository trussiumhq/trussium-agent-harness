from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from trussium_agent_harness.update_policy import (
    normalize_update_policy,
    update_policy_is_due,
    update_policy_allows_attempt,
    update_attempt_is_stale,
    update_attempt_is_pending,
)


def test_manual_is_default_and_never_due() -> None:
    policy = normalize_update_policy({})
    assert policy == {"mode": "manual", "timezone": None, "start": None, "end": None}
    assert not update_policy_is_due(policy)


def test_automatic_policy_is_due() -> None:
    assert update_policy_is_due({"mode": "automatic"})


@pytest.mark.parametrize(
    ("instant", "expected"),
    [
        ("2026-12-25T09:59:00+00:00", False),
        ("2026-12-25T10:00:00+00:00", True),
        ("2026-12-25T11:59:00+00:00", True),
        ("2026-12-25T12:00:00+00:00", False),
    ],
)
def test_maintenance_window_uses_timezone_and_half_open_interval(
    instant: str, expected: bool
) -> None:
    policy = normalize_update_policy({
        "mode": "maintenance_window",
        "timezone": "UTC",
        "start": "10:00",
        "end": "12:00",
    })
    assert update_policy_is_due(policy, datetime.fromisoformat(instant)) is expected


def test_overnight_maintenance_window() -> None:
    policy = normalize_update_policy({
        "mode": "maintenance_window",
        "timezone": "America/Los_Angeles",
        "start": "22:00",
        "end": "02:00",
    })
    instant = datetime(2026, 12, 25, 9, 30, tzinfo=ZoneInfo("UTC"))
    assert update_policy_is_due(policy, instant)


@pytest.mark.parametrize(
    "policy",
    [
        {"mode": "surprise"},
        {"mode": ["automatic"]},
        {"mode": "maintenance_window", "timezone": "Not/AZone", "start": "01:00", "end": "02:00"},
        {"mode": "maintenance_window", "timezone": "UTC", "start": "25:00", "end": "02:00"},
        {"mode": "maintenance_window", "timezone": "UTC", "start": "02:00", "end": "02:00"},
        {"mode": "maintenance_window", "timezone": "UTC", "start": "2:00", "end": "03:00"},
    ],
)
def test_invalid_policies_are_rejected(policy: dict[str, str]) -> None:
    with pytest.raises(ValueError):
        normalize_update_policy(policy)

def test_scheduler_does_not_dispatch_offline_or_duplicate_pending_attempts() -> None:
    policy = {"mode": "automatic"}
    assert not update_policy_allows_attempt(policy, online=False)
    assert not update_policy_allows_attempt(
        policy, online=True, attempt={"state": "queued"}
    )
    assert not update_policy_allows_attempt(
        policy,
        online=True,
        attempt={"state": "failed", "next_check_at": 200},
        now_timestamp=199,
    )
    assert update_policy_allows_attempt(
        policy,
        online=True,
        attempt={"state": "failed", "next_check_at": 200},
        now_timestamp=200,
    )
    assert update_policy_allows_attempt(policy, online=True, attempt=None)

def test_scheduler_fails_closed_for_malformed_persisted_attempt() -> None:
    assert not update_policy_allows_attempt(
        {"mode": "automatic"}, online=True, attempt={"state": ["queued"]}
    )

@pytest.mark.parametrize(
    "attempt",
    [
        {"state": "unknown"},
        {"state": "failed", "next_check_at": "nan"},
        {"state": "failed", "next_check_at": True},
        {"state": "failed", "next_check_at": False},
        {"state": "failed"},
    ],
)
def test_scheduler_fails_closed_for_unknown_state_or_invalid_retry_time(
    attempt: dict[str, object],
) -> None:
    assert not update_policy_allows_attempt(
        {"mode": "automatic"}, online=True, attempt=attempt, now_timestamp=1_800_000_000
    )



def test_interrupted_starting_attempt_becomes_retryable_after_timeout() -> None:
    start = datetime.fromisoformat("2026-12-25T10:00:00+00:00").timestamp()
    attempt = {"state": "starting", "started_at": "2026-12-25T10:00:00Z"}
    assert not update_attempt_is_stale(attempt, now_timestamp=start + 299)
    assert update_attempt_is_stale(attempt, now_timestamp=start + 300)
    assert not update_attempt_is_stale(attempt, now_timestamp=start - 1)


def test_stale_check_fails_closed_for_other_attempt_states() -> None:
    assert not update_attempt_is_stale({"state": "succeeded", "started_at": "bad"})
    assert not update_attempt_is_stale({"state": ["starting"], "started_at": "bad"})


@pytest.mark.parametrize("attempt", [
    {"state": "starting"},
    {"state": "queued", "started_at": "malformed"},
])
def test_missing_or_malformed_start_time_can_recover_after_authenticated_no_update(
    attempt: dict[str, object],
) -> None:
    assert update_attempt_is_stale(attempt, now_timestamp=1_800_000_000)



@pytest.mark.parametrize("attempt", [
    {"state": "starting"},
    {"state": "queued"},
])
def test_pending_attempt_predicate_accepts_only_known_pending_states(
    attempt: dict[str, str],
) -> None:
    assert update_attempt_is_pending(attempt)


@pytest.mark.parametrize("attempt", [
    None,
    {},
    {"state": ["queued"]},
    {"state": "failed"},
])
def test_pending_attempt_predicate_ignores_malformed_or_finished_states(
    attempt: object,
) -> None:
    assert not update_attempt_is_pending(attempt)
