"""TLS trust configuration for Harness-to-Sandbox worker connections."""

from __future__ import annotations

import os
import ssl
from pathlib import Path

import certifi


def worker_tls_verify(ca_bundle: str | None = None) -> ssl.SSLContext:
    """Return normal public trust, optionally augmented with a private worker CA.

    The custom bundle is additive: public roots from certifi remain trusted.
    Hostname verification and TLS certificate validation stay enabled.
    """
    context = ssl.create_default_context(cafile=certifi.where())
    configured = (ca_bundle or os.environ.get("TRUSSIUM_WORKER_CA_BUNDLE", "")).strip()
    if not configured:
        return context

    path = Path(configured).expanduser()
    if not path.is_file():
        raise ValueError(f"TRUSSIUM_WORKER_CA_BUNDLE is not a readable PEM bundle file: {path}")
    try:
        context.load_verify_locations(cafile=str(path))
    except (OSError, ssl.SSLError) as exc:
        raise ValueError(f"TRUSSIUM_WORKER_CA_BUNDLE is not a valid PEM CA bundle: {path}") from exc
    return context
