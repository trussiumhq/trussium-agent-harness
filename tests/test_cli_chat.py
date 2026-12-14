from trussium_agent_harness.cli import _repository_context


def test_repository_context_includes_working_directory():
    context = _repository_context()
    assert "[Repository context]" in context or "[Working directory]" in context
    assert "Path:" in context
