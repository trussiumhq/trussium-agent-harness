"""Deterministic discovery-cache behavior without network or provider calls."""

from __future__ import annotations

import asyncio
import threading
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from trussium_agent_harness.model_discovery import (
    ModelCatalog,
    ModelDiscoveryCache,
    ModelDiscoveryScope,
)
from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def scope(
    project: str | None = None,
    runtime: str = "http://runtime.invalid",
    coding: str = "model-a",
) -> ModelDiscoveryScope:
    result = ModelDiscoveryScope.from_config(
        project_id=project,
        runtime_url=runtime,
        discovery_url="http://runtime.invalid",
        coding_model=coding,
        vision_model="model-b",
        fallback_model="",
    )
    assert result is not None
    return result


def catalog(name: str, *, cacheable: bool = True) -> ModelCatalog:
    return ModelCatalog((name,), ((name, 4096),), cacheable)


def test_scope_expiry_and_eviction_are_deterministic() -> None:
    async def check() -> None:
        now = [0.0]
        cache = ModelDiscoveryCache(clock=lambda: now[0], max_entries=2)
        default = scope()
        project = scope(project="project-b")
        alternate_model = scope(coding="override")
        alternate_runtime = scope(runtime="http://other-runtime.invalid")

        assert await cache.get(default, lambda: catalog("initial")) == catalog("initial")
        now[0] = 14.99
        assert await cache.get(default, lambda: catalog("unused")) == catalog("initial")
        now[0] = 15.0
        assert await cache.get(default, lambda: catalog("refreshed")) == catalog("refreshed")
        assert await cache.get(project, lambda: catalog("project")) == catalog("project")
        assert await cache.get(alternate_model, lambda: catalog("override")) == catalog("override")
        # Same catalog source and defaults are not enough across projects, models,
        # or a deployment-target override.
        assert await cache.get(alternate_runtime, lambda: catalog("target")) == catalog("target")
        assert await cache.get(default, lambda: catalog("evicted")) == catalog("evicted")

    asyncio.run(check())


def test_concurrent_refresh_survives_a_disconnected_waiter() -> None:
    async def check() -> None:
        cache = ModelDiscoveryCache()
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = threading.Event()

        def load() -> ModelCatalog:
            loop.call_soon_threadsafe(started.set)
            assert release.wait(timeout=3)
            return catalog("shared")

        def unexpected_refresh() -> ModelCatalog:
            raise AssertionError("Concurrent request should share the refresh")

        first = asyncio.create_task(cache.get(scope(), load))
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            second = asyncio.create_task(cache.get(scope(), unexpected_refresh))
            await asyncio.sleep(0)
            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
        finally:
            release.set()
        assert await asyncio.wait_for(second, timeout=2) == catalog("shared")
        assert await cache.get(scope(), unexpected_refresh) == catalog("shared")

    asyncio.run(check())


def test_invalidating_during_refresh_prevents_old_results_repopulating() -> None:
    async def check() -> None:
        cache = ModelDiscoveryCache()
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = threading.Event()

        def outdated() -> ModelCatalog:
            loop.call_soon_threadsafe(started.set)
            assert release.wait(timeout=3)
            return catalog("old")

        old_request = asyncio.create_task(cache.get(scope(), outdated))
        try:
            await asyncio.wait_for(started.wait(), timeout=2)
            cache.invalidate()
            assert await cache.get(scope(), lambda: catalog("new")) == catalog("new")
        finally:
            release.set()
        assert await asyncio.wait_for(old_request, timeout=2) == catalog("old")
        assert await cache.get(scope(), lambda: catalog("unused")) == catalog("new")

    asyncio.run(check())


@pytest.mark.parametrize(
    "unsafe",
    [
        "http://user:synthetic@fixture.invalid",
        "https://fixture.invalid?token=synthetic",
        "https://fixture.invalid/runtime/synthetic",
        "https://fixture.invalid#synthetic",
    ],
)
def test_sensitive_or_ambiguous_runtime_urls_bypass_cache(unsafe: str) -> None:
    unsafe_scope = ModelDiscoveryScope.from_config(
        project_id=None,
        runtime_url=unsafe,
        discovery_url="http://fixture.invalid",
        coding_model="model",
        vision_model="model",
        fallback_model="",
    )
    assert unsafe_scope is None

    async def check() -> None:
        cache = ModelDiscoveryCache()
        assert await cache.get(unsafe_scope, lambda: catalog("first")) == catalog("first")
        assert await cache.get(unsafe_scope, lambda: catalog("second")) == catalog("second")

    asyncio.run(check())


@pytest.mark.parametrize("initial_status", [401, 503, 200])
def test_api_keeps_partial_errors_uncached_and_refreshes_after_settings_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, initial_status: int
) -> None:
    calls: list[str] = []

    def discovery(_client: httpx.Client, url: str) -> httpx.Response:
        calls.append(url)
        if url == "http://fixture.invalid/v1/models":
            # Return a successful local fallback while the runtime is transiently
            # unavailable. Neither that fallback nor a guessed window is cached.
            if calls.count(url) == 1:
                return httpx.Response(initial_status, json={"data": [None]})
            return httpx.Response(
                200, json={"data": [{"id": "runtime-model", "context_length": 8192}]}
            )
        if url == "http://other.invalid/v1/models":
            return httpx.Response(404)
        assert url == "http://127.0.0.1:11434/api/tags"
        return httpx.Response(200, json={"models": [{"name": "fallback"}]})

    monkeypatch.setattr(httpx.Client, "get", discovery)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    store = HarnessStore(tmp_path / "discovery.db")
    settings = store.get_settings().model_copy(update={"trussium_url": "http://fixture.invalid"})
    store.update_settings(settings)
    try:
        with TestClient(create_app(store=store)) as client:
            first = client.request("GET", "/api/models").json()
            assert first["models"][0] == "fallback"
            assert first["model_context_limits"] == {}
            second = client.request("GET", "/api/models").json()
            assert second["models"][:2] == ["runtime-model", "fallback"]
            assert second["model_context_limits"] == {"runtime-model": 8192}
            assert client.request("GET", "/api/models").json() == second
            assert len(calls) == 4

            # Even a non-discovery settings save invalidates the prior snapshot.
            update = settings.model_copy(update={"screenshot_max_dim": 640})
            assert client.put("/api/settings", json=update.model_dump()).status_code == 200
            assert client.request("GET", "/api/models").json() == second
            assert len(calls) == 6

            other = update.model_copy(
                update={"trussium_url": "http://other.invalid", "coding_model": "changed"}
            )
            assert client.put("/api/settings", json=other.model_dump()).status_code == 200
            body = client.request("GET", "/api/models").json()
            assert body["coding_model"] == "changed"
            assert body["models"][:2] == ["fallback", "changed"]
            assert body["model_context_limits"] == {}
            assert client.request("GET", "/api/models").json() == body
            assert len(calls) == 8
    finally:
        store.close()
