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


def test_chat_ignores_sse_done_and_matches_help_banner(monkeypatch, capsys):
    from contextlib import contextmanager
    import trussium_agent_harness.cli as cli

    prompts = iter(["/help", "hello", "/exit"])
    monkeypatch.setattr("builtins.input", lambda _prompt="": next(prompts))

    class FakeResponse:
        def __init__(self, payload):
            self._payload = payload

        def raise_for_status(self):
            return None

        def json(self):
            return self._payload

    class FakeStream:
        def iter_lines(self):
            return iter([
                "data: [DONE]",
                "data: not-json",
                'data: {"type": "status", "message": "working"}',
                'data: ["not-a-dict"]',
            ])

    class FakeClient:
        def __init__(self, **_kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def get(self, path):
            if path == "/health/live":
                return FakeResponse({"status": "ok"})
            if path == "/api/sessions/sess-12345678/messages":
                return FakeResponse([{"role": "assistant", "content": "done!"}])
            raise AssertionError(path)

        def post(self, path, json=None):
            if path == "/api/sessions":
                return FakeResponse({"id": "sess-12345678"})
            if path == "/api/runs":
                return FakeResponse({"id": "run-1"})
            raise AssertionError(path)

        @contextmanager
        def stream(self, method, path, timeout=None):
            assert method == "GET"
            assert path == "/api/runs/run-1/events"
            yield FakeStream()

    monkeypatch.setattr(cli.httpx, "Client", FakeClient)
    assert cli._chat("http://127.0.0.1:8787", project_id=None, model=None) == 0
    out = capsys.readouterr().out
    assert out.count("Commands: /help, /status, /settings, /set KEY VALUE, /model <name>, /exit") == 2
    assert "working" in out
    assert "done!" in out
