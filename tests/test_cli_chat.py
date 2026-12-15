from trussium_agent_harness.cli import _checksum_names, _display_settings, _repository_context


def test_repository_context_includes_working_directory():
    context = _repository_context()
    assert "[Repository context]" in context or "[Working directory]" in context
    assert "Path:" in context


def test_display_settings_redacts_provider_secrets():
    output = _display_settings({"gemini_api_key": "secret", "coding_model": "local"})
    assert "gemini_api_key=configured" in output
    assert "secret" not in output


def test_checksum_candidates_include_platform_manifest():
    assert _checksum_names()[0].startswith("SHA256SUMS-")
