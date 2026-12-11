from trussium_agent_harness.harness_surface import HarnessSurface


def test_harness_surface_save_load_and_dedup_lessons(tmp_path):
    surface = HarnessSurface(tmp_path)
    snap = surface.save(
        instructions="Always run pytest before committing.",
        guardrails="Never edit .env files.",
    )
    assert "pytest" in snap.instructions
    assert "Never edit .env" in snap.guardrails

    surface.append_lesson("Use PYTHONPATH=src for tests.")
    lessons = surface.append_lesson("Use PYTHONPATH=src for tests.")
    assert lessons.count("PYTHONPATH=src") == 1
