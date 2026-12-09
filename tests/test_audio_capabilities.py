from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app


def test_audio_capabilities_endpoint() -> None:
    client = TestClient(create_app())
    res = client.get("/api/audio/capabilities")
    assert res.status_code == 200
    data = res.json()
    assert "stt" in data and "whisper" in data["stt"]
    assert "tts" in data and "piper" in data["tts"] and "kokoro" in data["tts"]


def test_audio_transcribe_endpoint() -> None:
    client = TestClient(create_app())
    res = client.post("/api/audio/transcribe")
    assert res.status_code == 200
    assert "backend" in res.json()
