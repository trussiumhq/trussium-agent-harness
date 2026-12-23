from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts.prepare_native_bundle import _checksum_asset_name


@pytest.mark.parametrize(
    ("archive", "checksum"),
    [
        (
            "trussium-mcp-sandbox-v0.18.1-linux-x86_64.tar.gz",
            "trussium-mcp-sandbox-v0.18.1-linux-x86_64.sha256",
        ),
        (
            "trussium-mcp-sandbox-v0.18.1-windows-x86_64.zip",
            "trussium-mcp-sandbox-v0.18.1-windows-x86_64.sha256",
        ),
    ],
)
def test_checksum_sidecar_matches_release_asset_convention(archive: str, checksum: str):
    assert _checksum_asset_name(archive) == checksum


def test_checksum_sidecar_rejects_unknown_archive_type():
    with pytest.raises(RuntimeError, match="Unsupported worker archive format"):
        _checksum_asset_name("worker.bin")
