from __future__ import annotations

import ssl
from pathlib import Path
from typing import Any

import pytest

from trussium_agent_harness import worker_tls
from trussium_agent_harness.config import HarnessConfig


def test_worker_tls_keeps_public_roots_and_adds_custom_bundle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    bundle = tmp_path / "worker-ca.pem"
    bundle.write_text("-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n")
    calls: list[tuple[str, Any]] = []

    class FakeContext:
        def load_verify_locations(self, *, cafile: str) -> None:
            calls.append(("extra", cafile))

    def create_default_context(*, cafile: str) -> FakeContext:
        calls.append(("default", cafile))
        return FakeContext()

    monkeypatch.setattr(worker_tls.ssl, "create_default_context", create_default_context)
    context = worker_tls.worker_tls_verify(str(bundle))

    assert isinstance(context, FakeContext)
    assert calls == [("default", worker_tls.certifi.where()), ("extra", str(bundle))]


def test_worker_ca_bundle_environment_is_read_by_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("TRUSSIUM_WORKER_CA_BUNDLE", "/etc/trussium/worker-ca.pem")

    config = HarnessConfig.from_env()

    assert config.worker_ca_bundle == "/etc/trussium/worker-ca.pem"


def test_worker_tls_rejects_missing_ca_bundle(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="TRUSSIUM_WORKER_CA_BUNDLE"):
        worker_tls.worker_tls_verify(str(tmp_path / "missing.pem"))

