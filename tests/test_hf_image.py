import base64
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from fastapi.testclient import TestClient

from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def test_hf_token_persists_and_enables_image_generation(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("HF_TOKEN", raising=False)
    monkeypatch.setattr("trussium_agent_harness.server._hosted_image_configured", lambda: False)
    store = HarnessStore(db_path=tmp_path / "harness.db")
    client = TestClient(create_app(store=store))

    current = client.get("/api/settings").json()
    assert current["hf_token"] == ""

    limits_before = client.get("/api/usage/limits").json()
    assert limits_before["image_generation_supported"] is False

    current["hf_token"] = "hf_test_token_123"
    saved = client.put("/api/settings", json=current)
    assert saved.status_code == 200
    assert saved.json()["hf_token"] == "hf_test_token_123"

    limits_after = client.get("/api/usage/limits").json()
    assert limits_after["image_generation_supported"] is True

    current["hf_token"] = ""
    client.put("/api/settings", json=current)
    assert client.get("/api/usage/limits").json()["image_generation_supported"] is False


def test_hf_image_generate_returns_base64_image(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("HF_TOKEN", raising=False)
    store = HarnessStore(db_path=tmp_path / "harness.db")
    client = TestClient(create_app(store=store))

    settings = client.get("/api/settings").json()
    settings["hf_token"] = "hf_test_token_123"
    client.put("/api/settings", json=settings)

    fake_png = b"\x89PNG\r\n\x1a\nfake"
    mock_post_resp = httpx.Response(200, json={"images": [{"url": "https://cdn.example/out.png"}]})
    mock_get_resp = httpx.Response(200, content=fake_png, headers={"content-type": "image/png"})
    with patch("httpx.AsyncClient.post", new=AsyncMock(return_value=mock_post_resp)) as mock_post, patch(
        "httpx.AsyncClient.get", new=AsyncMock(return_value=mock_get_resp)
    ) as mock_get:
        res = client.post("/api/image/generate", json={"prompt": "a clean blue truss icon"})

    assert res.status_code == 200
    body = res.json()
    assert body["provider"] == "huggingface"
    assert body["model"] == "black-forest-labs/FLUX.1-schnell"
    assert body["image"]["image_media_type"] == "image/png"
    assert body["image"]["image_data"] == base64.b64encode(fake_png).decode("ascii")
    assert mock_post.await_count == 1
    assert mock_get.await_count == 1


def test_hf_image_generate_binary_fallback(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("HF_TOKEN", raising=False)
    store = HarnessStore(db_path=tmp_path / "harness.db")
    client = TestClient(create_app(store=store))

    settings = client.get("/api/settings").json()
    settings["hf_token"] = "hf_test_token_123"
    client.put("/api/settings", json=settings)

    fake_png = b"\x89PNG\r\n\x1a\nbinary"
    mock_post_resp = httpx.Response(200, content=fake_png, headers={"content-type": "image/png"})
    with patch("httpx.AsyncClient.post", new=AsyncMock(return_value=mock_post_resp)):
        res = client.post("/api/image/generate", json={"prompt": "a clean blue truss icon"})

    assert res.status_code == 200
    assert res.json()["image"]["image_data"] == base64.b64encode(fake_png).decode("ascii")
