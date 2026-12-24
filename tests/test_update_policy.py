from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from trussium_agent_harness.update_policy import (
    normalize_update_policy,
    update_policy_is_due,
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
        {"mode": "maintenance_window", "timezone": "Not/AZone", "start": "01:00", "end": "02:00"},
        {"mode": "maintenance_window", "timezone": "UTC", "start": "25:00", "end": "02:00"},
        {"mode": "maintenance_window", "timezone": "UTC", "start": "02:00", "end": "02:00"},
        {"mode": "maintenance_window", "timezone": "UTC", "start": "2:00", "end": "03:00"},
    ],
)
def test_invalid_policies_are_rejected(policy: dict[str, str]) -> None:
    with pytest.raises(ValueError):
        normalize_update_policy(policy)
