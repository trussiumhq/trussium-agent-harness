from __future__ import annotations

import subprocess
import sys
import types
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import trussium_agent_harness.server as server
from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


@pytest.fixture(autouse=True)
def clear_whisper_model_cache():
    server._get_local_whisper_model.cache_clear()
    yield
    server._get_local_whisper_model.cache_clear()


def _client(tmp_path: Path) -> TestClient:
    store = HarnessStore(db_path=tmp_path / "harness.db")
    return TestClient(create_app(store=store))


def test_audio_transcription_uses_local_whisper_and_preserves_container_type(
    monkeypatch, tmp_path: Path
) -> None:
    observed: dict[str, object] = {}

    class FakeWhisperModel:
        def __init__(self, model: str, compute_type: str) -> None:
            observed["model"] = model
            observed["compute_type"] = compute_type

        def transcribe(self, path: str):
            audio_path = Path(path)
            observed["suffix"] = audio_path.suffix
            observed["payload"] = audio_path.read_bytes()
            return iter([types.SimpleNamespace(text="  hello from whisper  ")]), None

    monkeypatch.setitem(
        sys.modules,
        "faster_whisper",
        types.SimpleNamespace(WhisperModel=FakeWhisperModel),
    )
    monkeypatch.setenv("WHISPER_MODEL", "tiny")

    with _client(tmp_path) as client:
        response = client.post(
            "/api/audio/transcribe",
            files={"file": ("voice.mp4", b"sample-audio", "audio/mp4")},
        )

    assert response.status_code == 200
    assert response.json() == {
        "text": "hello from whisper",
        "provider": "faster-whisper",
    }
    assert observed == {
        "model": "tiny",
        "compute_type": "int8",
        "suffix": ".mp4",
        "payload": b"sample-audio",
    }


def test_audio_transcription_falls_back_after_local_whisper_failure(
    monkeypatch, tmp_path: Path
) -> None:
    class BrokenWhisperModel:
        def __init__(self, model: str, compute_type: str) -> None:
            raise RuntimeError("local model is unavailable")

    class FakeResponse:
        status_code = 200

        @staticmethod
        def json() -> dict[str, str]:
            return {"text": "fallback transcript"}

    class FakeAsyncClient:
        def __init__(self, timeout: float) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_args) -> None:
            return None

        async def post(self, url: str, **kwargs):
            assert url.endswith("/audio/transcriptions")
            assert kwargs["headers"]["Authorization"] == "Bearer configured-key"
            assert kwargs["files"]["file"][2] == "audio/mp4"
            return FakeResponse()

    monkeypatch.setitem(
        sys.modules,
        "faster_whisper",
        types.SimpleNamespace(WhisperModel=BrokenWhisperModel),
    )
    monkeypatch.setattr(
        "trussium_agent_harness.server.httpx.AsyncClient", FakeAsyncClient
    )
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    store = HarnessStore(db_path=tmp_path / "harness.db")
    store.update_settings(
        store.get_settings().model_copy(update={"openai_api_key": "configured-key"})
    )

    with TestClient(create_app(store=store)) as client:
        response = client.post(
            "/api/audio/transcribe",
            files={"file": ("voice.mp4", b"sample-audio", "audio/mp4")},
        )

    assert response.status_code == 200
    assert response.json() == {"text": "fallback transcript", "provider": "openai"}


def test_audio_transcription_reuses_local_whisper_model_for_live_segments(
    monkeypatch, tmp_path: Path
) -> None:
    loads = 0

    class FakeWhisperModel:
        def __init__(self, _model: str, compute_type: str) -> None:
            nonlocal loads
            assert compute_type == "int8"
            loads += 1

        def transcribe(self, _path: str):
            return iter([types.SimpleNamespace(text="segment transcript")]), None

    monkeypatch.setitem(
        sys.modules,
        "faster_whisper",
        types.SimpleNamespace(WhisperModel=FakeWhisperModel),
    )

    with _client(tmp_path) as client:
        responses = [
            client.post(
                "/api/audio/transcribe",
                files={"file": ("voice.wav", b"pcm segment", "audio/wav")},
            )
            for _ in range(2)
        ]

    assert all(response.status_code == 200 for response in responses)
    assert all(
        response.json()["provider"] == "faster-whisper" for response in responses
    )
    assert loads == 1


def test_audio_transcription_rejects_empty_payload(tmp_path: Path) -> None:
    with _client(tmp_path) as client:
        response = client.post(
            "/api/audio/transcribe", files={"file": ("voice.webm", b"", "audio/webm")}
        )

    assert response.status_code == 400


def test_audio_transcription_reports_missing_backend_instead_of_server_error(
    monkeypatch, tmp_path: Path
) -> None:
    monkeypatch.setitem(sys.modules, "faster_whisper", None)
    monkeypatch.setattr(Path, "is_file", lambda _path: False)
    monkeypatch.delenv("TRUSSIUM_STT_PYTHON", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("CF_ACCOUNT_ID", raising=False)
    monkeypatch.delenv("CF_API_TOKEN", raising=False)

    with _client(tmp_path) as client:
        response = client.post(
            "/api/audio/transcribe",
            files={"file": ("voice.webm", b"sample-audio", "audio/webm")},
        )

    assert response.status_code == 503
    assert "No speech-to-text backend" in response.json()["detail"]


def test_audio_transcription_handles_subprocess_backend_failure(
    monkeypatch, tmp_path: Path
) -> None:
    monkeypatch.setitem(sys.modules, "faster_whisper", None)
    monkeypatch.setenv("TRUSSIUM_STT_PYTHON", "/configured/python")
    monkeypatch.setattr(Path, "is_file", lambda _path: True)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("CF_ACCOUNT_ID", raising=False)
    monkeypatch.delenv("CF_API_TOKEN", raising=False)

    async def fail_to_start(*_args, **_kwargs):
        raise subprocess.SubprocessError("could not start local STT process")

    monkeypatch.setattr(server.asyncio, "create_subprocess_exec", fail_to_start)

    with _client(tmp_path) as client:
        response = client.post(
            "/api/audio/transcribe",
            files={"file": ("voice.wav", b"sample-audio", "audio/wav")},
        )

    assert response.status_code == 503
    assert "Local Whisper could not transcribe" in response.json()["detail"]
