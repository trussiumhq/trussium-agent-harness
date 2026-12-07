from trussium_agent_harness.loop import filter_switch_candidates


def test_filter_switch_candidates_pinned() -> None:
    assert filter_switch_candidates(
        ["gemini-2.5-flash", "gemini-2.5-pro"], routing_profile="pinned"
    ) == ["gemini-2.5-flash"]


def test_filter_switch_candidates_allowed_models() -> None:
    result = filter_switch_candidates(
        ["ollama/local", "gemini-2.5-flash", "gemini-2.5-pro", "gpt-4o"],
        routing_profile="balanced",
        allowed_models=["ollama/local", "gemini-2.5-pro"],
    )
    assert result == ["ollama/local", "gemini-2.5-pro"]


def test_allowlist_applies_before_pinned_selection() -> None:
    assert filter_switch_candidates(
        ["blocked", "eligible"], routing_profile="pinned", allowed_models=["eligible"]
    ) == ["eligible"]


def test_empty_allowlist_and_no_matches_fail_closed() -> None:
    assert filter_switch_candidates(["one"], allowed_models=[]) == []
    assert filter_switch_candidates(["one"], allowed_models=["other"]) == []


def test_unknown_routing_profile_is_rejected() -> None:
    import pytest

    with pytest.raises(ValueError, match="Unknown routing profile"):
        filter_switch_candidates(["one"], routing_profile="mystery")
