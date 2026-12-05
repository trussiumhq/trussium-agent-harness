"""Bounded, per-app discovery snapshots for configured runtime model catalogs."""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from time import monotonic
from urllib.parse import urlparse


@dataclass(frozen=True)
class ModelCatalog:
    models: tuple[str, ...]
    context_limits: tuple[tuple[str, int], ...]
    cacheable: bool


@dataclass(frozen=True)
class ModelDiscoveryScope:
    project_id: str | None
    runtime_origin: str
    discovery_origin: str
    coding_model: str
    vision_model: str
    fallback_model: str

    @classmethod
    def from_config(
        cls,
        *,
        project_id: str | None,
        runtime_url: str,
        discovery_url: str,
        coding_model: str,
        vision_model: str,
        fallback_model: str,
    ) -> ModelDiscoveryScope | None:
        runtime = _cacheable_origin(runtime_url)
        discovery = _cacheable_origin(discovery_url)
        if runtime is None or discovery is None:
            return None
        return cls(project_id, runtime, discovery, coding_model, vision_model, fallback_model)


def _cacheable_origin(url: str) -> str | None:
    # Arbitrary paths and query strings can carry credentials. Keep serving
    # those URLs as before, but never copy them into discovery cache keys.
    if any(c.isspace() for c in url) or "?" in url or "#" in url:
        return None
    try:
        parts = urlparse(url)
        if (
            parts.scheme not in {"http", "https"}
            or not parts.hostname
            or parts.username is not None
            or parts.password is not None
            or parts.path not in {"", "/"}
            or parts.params
        ):
            return None
        return f"{parts.scheme}://{parts.netloc}"
    except ValueError:
        return None


class ModelDiscoveryCache:
    """Short-lived snapshots; used exclusively on the app's async event loop."""

    def __init__(
        self,
        *,
        ttl_seconds: float = 15.0,
        max_entries: int = 32,
        clock: Callable[[], float] = monotonic,
    ) -> None:
        self._ttl = ttl_seconds
        self._max_entries = max_entries
        self._clock = clock
        self._snapshots: OrderedDict[ModelDiscoveryScope, tuple[float, ModelCatalog]] = (
            OrderedDict()
        )
        self._in_flight: dict[ModelDiscoveryScope, asyncio.Task[ModelCatalog]] = {}

    def invalidate(self) -> None:
        # Earlier requests may finish using their original config, but no old
        # refresh can publish into the newly effective generation.
        self._snapshots.clear()
        self._in_flight.clear()

    async def get(
        self,
        scope: ModelDiscoveryScope | None,
        load: Callable[[], ModelCatalog],
    ) -> ModelCatalog:
        if scope is None:
            return await asyncio.to_thread(load)
        snapshot = self._snapshots.get(scope)
        if snapshot is not None and self._clock() < snapshot[0]:
            self._snapshots.move_to_end(scope)
            return snapshot[1]
        self._snapshots.pop(scope, None)
        refresh = self._in_flight.get(scope)
        if refresh is None:
            refresh = asyncio.create_task(self._refresh(scope, load))
            self._in_flight[scope] = refresh
            refresh.add_done_callback(self._observe)
        # One disconnected request must not cancel a refresh shared with others.
        return await asyncio.shield(refresh)

    async def _refresh(
        self, scope: ModelDiscoveryScope, load: Callable[[], ModelCatalog]
    ) -> ModelCatalog:
        current = asyncio.current_task()
        try:
            catalog = await asyncio.to_thread(load)
            if self._in_flight.get(scope) is current and catalog.cacheable:
                self._snapshots[scope] = (self._clock() + self._ttl, catalog)
                self._snapshots.move_to_end(scope)
                if len(self._snapshots) > self._max_entries:
                    self._snapshots.popitem(last=False)
            return catalog
        finally:
            if self._in_flight.get(scope) is current:
                self._in_flight.pop(scope, None)

    @staticmethod
    def _observe(task: asyncio.Task[ModelCatalog]) -> None:
        if not task.cancelled():
            task.exception()
