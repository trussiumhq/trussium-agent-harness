"""Issue short-lived, single-use approvals for an explicitly approved fleet action."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from collections.abc import Mapping
from typing import Any


def canonical_json(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def issue_approval_header(
    secret: str,
    *,
    node_id: str,
    run_id: str,
    tool: str,
    arguments: Mapping[str, Any],
    ttl_seconds: int = 30,
) -> str:
    if len(secret.encode()) < 32:
        raise ValueError("fleet approval secret must be at least 32 bytes")
    now = int(time.time())
    payload = {
        "node_id": node_id,
        "run_id": run_id,
        "tool": tool,
        "arguments_sha256": hashlib.sha256(canonical_json(dict(arguments))).hexdigest(),
        "issued_at": now,
        "expires_at": now + min(max(ttl_seconds, 1), 60),
        "nonce": secrets.token_urlsafe(24),
    }
    encoded = base64.urlsafe_b64encode(canonical_json(payload)).decode().rstrip("=")
    signature = hmac.new(secret.encode(), f"v1.{encoded}".encode(), hashlib.sha256).digest()
    signature_part = base64.urlsafe_b64encode(signature).decode().rstrip("=")
    return f"v1.{encoded}.{signature_part}"
