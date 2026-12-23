from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from scripts import prepare_native_bundle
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


def test_missing_guided_installer_is_fetched_from_release_tag(tmp_path: Path, monkeypatch):
    root = tmp_path / "trussium-mcp-sandbox"
    root.mkdir()
    calls: list[tuple[str, Path]] = []

    def download(url: str, destination: Path) -> None:
        calls.append((url, destination))
        destination.write_text("#!/bin/sh\n", encoding="utf-8")

    monkeypatch.setattr(prepare_native_bundle, "_download", download)
    installer = prepare_native_bundle._ensure_installer(root, "v0.18.1", "Linux")

    assert installer.name == "install-worker.sh"
    assert calls == [
        (
            "https://raw.githubusercontent.com/trussiumhq/trussium-mcp-sandbox/v0.18.1/scripts/install-worker.sh",
            installer,
        )
    ]
