from trussium_agent_harness.trace_refiner import compare_traces, propose_from_trace


def test_propose_from_trace_and_compare_traces():
    prop = propose_from_trace(
        status="error",
        steps=1,
        final_answer="401 Unauthorized",
        events=[{"type": "error", "message": "401 Unauthorized"}],
    )
    assert prop is not None
    assert prop.reason == "auth_failure"

    assert compare_traces(
        [{"type": "error"}, {"type": "step_started"}],
        [{"type": "step_started"}, {"type": "completed"}],
    )
    assert not compare_traces(
        [{"type": "step_started"}],
        [{"type": "error"}, {"type": "step_started"}],
    )
