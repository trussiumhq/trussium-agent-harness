from trussium_agent_harness.demo_runtime import DemoRuntime


def test_demo_runtime_deterministic_success_and_error():
    rt = DemoRuntime()
    ok = rt.run("Summarize repository")
    assert ok.status == "finished"
    assert ok.steps == 2
    assert ok.final_answer == "[Demo] Completed: Summarize repository"
    assert [e["type"] for e in ok.events] == ["step_started", "tool_call", "tool_result", "step_started", "completed"]

    err = rt.run("Trigger error case")
    assert err.status == "error"
    assert err.steps == 1
