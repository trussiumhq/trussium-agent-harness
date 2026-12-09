import base64
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def test_cf_credentials_persist_and_enable_image_generation(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("CF_ACCOUNT_ID", raising=False)
    monkeypatch.delenv("CF_API_TOKEN", raising=False)
    monkeypatch.delenv("HF_TOKEN", raising=False)
    monkeypatch.setattr("trussium_agent_harness.server._hosted_image_configured", lambda: False)

    store = HarnessStore(db_path=tmp_path / "harness.db")
    client = TestClient(create_app(store=store))

    current = client.get("/api/settings").json()
    assert current["cf_account_id"] == ""
    assert current["cf_api_token"] == ""
    assert client.get("/api/usage/limits").json()["image_generation_supported"] is False

    current["cf_account_id"] = "acct_123456"
    current["cf_api_token"] = "cf_tok_secret"
    saved = client.put("/api/settings", json=current)
    assert saved.status_code == 200
    assert saved.json()["cf_account_id"] == "acct_123456"
    assert saved.json()["cf_api_token"] == "cf_tok_secret"
    assert client.get("/api/usage/limits").json()["image_generation_supported"] is True


def test_cf_image_generate_returns_json_base64_and_prioritizes_cloudflare(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("CF_ACCOUNT_ID", raising=False)
    monkeypatch.delenv("CF_API_TOKEN", raising=False)
    monkeypatch.delenv("HF_TOKEN", raising=False)

    store = HarnessStore(db_path=tmp_path / "harness.db")
    client = TestClient(create_app(store=store))

    settings = client.get("/api/settings").json()
    settings["cf_account_id"] = "acct_123456"
    settings["cf_api_token"] = "cf_tok_secret"
    settings["hf_token"] = "hf_ignored_when_cf_set"
    client.put("/api/settings", json=settings)

    fake_b64 = base64.b64encode(b"\xff\xd8\xff\xe0fakejpeg").decode("ascii")
    mock_resp = httpx.Response(200, json={"success": True, "result": {"image": fake_b64}})
    with patch("httpx.AsyncClient.post", new=AsyncMock(return_value=mock_resp)) as mock_post:
        res = client.post("/api/image/generate", json={"prompt": "blue wireframe dashboard"})

    assert res.status_code == 200
    body = res.json()
    assert body["provider"] == "cloudflare"
    assert body["model"] == "@cf/black-forest-labs/flux-1-schnell"
    assert body["image"]["image_media_type"] == "image/jpeg"
    assert body["image"]["image_data"] == fake_b64
    called_url = mock_post.call_args.args[0]
    assert called_url == "https://api.cloudflare.com/client/v4/accounts/acct_123456/ai/run/@cf/black-forest-labs/flux-1-schnell"


def test_cf_model_discovery_populates_api_models(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("CF_ACCOUNT_ID", raising=False)
    monkeypatch.delenv("CF_API_TOKEN", raising=False)
    monkeypatch.delenv("HF_TOKEN", raising=False)

    store = HarnessStore(db_path=tmp_path / "harness.db")
    client = TestClient(create_app(store=store))

    settings = client.get("/api/settings").json()
    settings["cf_account_id"] = "acct_123456"
    settings["cf_api_token"] = "cf_tok_secret"
    client.put("/api/settings", json=settings)

    async def fake_get(self, url: str, *args, **kwargs):
        task = (kwargs.get("params") or {}).get("task")
        if task == "Text-to-Image":
            return httpx.Response(
                200,
                json={"success": True, "result": [{"name": "@cf/black-forest-labs/flux-2-klein-4b"}, {"name": "@cf/black-forest-labs/flux-1-schnell"}]},
            )
        if task == "Automatic Speech Recognition":
            return httpx.Response(200, json={"success": True, "result": [{"name": "@cf/openai/whisper"}]})
        return httpx.Response(404)

    with patch("httpx.AsyncClient.get", new=fake_get):
        res = client.get("/api/models")

    assert res.status_code == 200
    data = res.json()
    assert "@cf/black-forest-labs/flux-1-schnell" in data["models"]
    assert "@cf/black-forest-labs/flux-2-klein-4b" in data["models"]
    assert "@cf/openai/whisper" in data["models"]
    assert data["model_capabilities"]["@cf/black-forest-labs/flux-1-schnell"]["image_generation"] is True
    assert data["model_capabilities"]["@cf/black-forest-labs/flux-1-schnell"]["provider"] == "Cloudflare Workers AI"
    assert data["model_capabilities"]["@cf/openai/whisper"]["audio_stt"] is True


def test_cf_image_generate_respects_explicit_cf_image_model(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("CF_ACCOUNT_ID", raising=False)
    monkeypatch.delenv("CF_API_TOKEN", raising=False)
    store = HarnessStore(db_path=tmp_path / "harness.db")
    client = TestClient(create_app(store=store))

    settings = client.get("/api/settings").json()
    settings["cf_account_id"] = "acct_123456"
    settings["cf_api_token"] = "cf_tok_secret"
    client.put("/api/settings", json=settings)

    fake_b64 = base64.b64encode(b"img").decode("ascii")
    mock_resp = httpx.Response(200, json={"success": True, "result": {"image": fake_b64}})
    with patch("httpx.AsyncClient.post", new=AsyncMock(return_value=mock_resp)) as mock_post:
        res = client.post(
            "/api/image/generate",
            json={"prompt": "blue icon", "model": "@cf/black-forest-labs/flux-2-klein-4b"},
        )

    assert res.status_code == 200
    assert res.json()["model"] == "@cf/black-forest-labs/flux-2-klein-4b"
    assert mock_post.call_args.args[0].endswith("/ai/run/@cf/black-forest-labs/flux-2-klein-4b")
