from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def test_transcribe_missing_file(tmp_path):
    app = create_app(store=HarnessStore(tmp_path / "harness.db"))
    client = TestClient(app)
    res = client.post("/api/audio/transcribe")
    assert res.status_code == 200
    assert res.json()["error"] == "no_audio_file"


def test_transcribe_gemini_primary_and_cf_fallback_on_429(tmp_path):
    app = create_app(store=HarnessStore(tmp_path / "harness.db"))
    client = TestClient(app)
    put_res = client.put(
        "/api/settings",
        json={
            "gemini_api_key": "gem-test-key",
            "cf_account_id": "cf-acc-123",
            "cf_api_token": "cf-tok-123",
        },
    )
    assert put_res.status_code == 200

    gem_ok = MagicMock()
    gem_ok.status_code = 200
    gem_ok.json.return_value = {
        "candidates": [{"content": {"parts": [{"text": "hello from gemini"}]}}]
    }

    with patch("trussium_agent_harness.server.httpx.AsyncClient") as mock_client:
        mock_client.return_value.__aenter__.return_value.post = AsyncMock(return_value=gem_ok)
        res = client.post(
            "/api/audio/transcribe",
            files={"file": ("recording.webm", b"webm-bytes", "audio/webm")},
        )
    assert res.status_code == 200
    assert res.json() == {
        "text": "hello from gemini",
        "backend": "gemini",
        "model": "gemini-3.5-flash-lite",
        "fallback_used": False,
    }

    gem_429 = MagicMock()
    gem_429.status_code = 429
    gem_429.text = "RESOURCE_EXHAUSTED"
    cf_ok = MagicMock()
    cf_ok.status_code = 200
    cf_ok.json.return_value = {"result": {"text": "hello from cloudflare"}}

    with patch("trussium_agent_harness.server.httpx.AsyncClient") as mock_client:
        mock_client.return_value.__aenter__.return_value.post = AsyncMock(side_effect=[gem_429, cf_ok])
        res = client.post(
            "/api/audio/transcribe",
            files={"file": ("recording.webm", b"webm-bytes", "audio/webm")},
        )
    assert res.status_code == 200
    assert res.json() == {
        "text": "hello from cloudflare",
        "backend": "cloudflare",
        "model": "@cf/openai/whisper",
        "fallback_used": True,
    }


def test_transcribe_rejects_oversized_audio(tmp_path):
    app = create_app(store=HarnessStore(tmp_path / "harness.db"))
    client = TestClient(app)
    res = client.post(
        "/api/audio/transcribe",
        files={"file": ("big.webm", b"a" * (20 * 1024 * 1024 + 1), "audio/webm")},
    )
    assert res.status_code == 413
    assert "audio_too_large" in res.json()["detail"]
