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
            "trussium-mcp-sandbox-v0.18.1-linux-x86_64.tar.gz.sha256",
        ),
        (
            "trussium-mcp-sandbox-v0.18.1-windows-x86_64.zip",
            "trussium-mcp-sandbox-v0.18.1-windows-x86_64.zip.sha256",
        ),
    ],
)
def test_checksum_sidecar_matches_release_asset_convention(archive: str, checksum: str):
    assert _checksum_asset_name(archive) == checksum


def test_checksum_sidecar_rejects_unknown_archive_type():
    with pytest.raises(RuntimeError, match="Unsupported worker archive format"):
        _checksum_asset_name("worker.bin")


def test_release_api_request_uses_workflow_token_without_authenticating_asset_downloads(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv("GH_TOKEN", "workflow-token")

    api_request = prepare_native_bundle._request(
        prepare_native_bundle.RELEASES_API,
        "application/vnd.github+json",
        authenticate=True,
    )
    asset_request = prepare_native_bundle._request(
        "https://objects.githubusercontent.com/worker.tar.gz",
        "application/octet-stream",
    )

    assert api_request.get_header("Authorization") == "Bearer workflow-token"
    assert asset_request.get_header("Authorization") is None


def test_legacy_macos_validation_can_use_universal_worker_archive():
    assets = {"trussium-mcp-sandbox-v0.18.1-macos-universal.tar.gz": {"name": "universal"}}

    assert prepare_native_bundle._select_worker_asset(
        assets,
        "macos-11plus-arm64.tar.gz",
        system="Darwin",
        allow_preview_fallback=True,
    ) == {"name": "universal"}


def test_legacy_macos_worker_fallback_is_not_used_for_release_packaging():
    assets = {"trussium-mcp-sandbox-v0.18.1-macos-universal.tar.gz": {"name": "universal"}}

    assert prepare_native_bundle._select_worker_asset(
        assets,
        "macos-11plus-arm64.tar.gz",
        system="Darwin",
        allow_preview_fallback=False,
    ) is None


def _macos_release(tag: str, architectures: tuple[str, ...]) -> dict[str, object]:
    assets = []
    for architecture in architectures:
        name = f"trussium-mcp-sandbox-{tag}-macos-11plus-{architecture}.tar.gz"
        assets.extend(({"name": name}, {"name": f"{name}.sha256"}))
    return {"tag_name": tag, "draft": False, "prerelease": False, "assets": assets}


def test_preview_uses_newest_complete_worker_release_when_latest_lacks_arm64(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(prepare_native_bundle.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(prepare_native_bundle.platform, "machine", lambda: "arm64")
    releases = [
        _macos_release("v0.20.0", ("x86_64",)),
        _macos_release("v0.19.5", ("arm64", "x86_64")),
    ]

    release, assets = prepare_native_bundle._select_worker_release(
        releases,
        system="Darwin",
        allow_preview_fallback=True,
    )

    assert release["tag_name"] == "v0.19.5"
    assert "trussium-mcp-sandbox-v0.19.5-macos-11plus-arm64.tar.gz" in assets


def test_production_worker_packaging_rejects_incomplete_newest_release(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setattr(prepare_native_bundle.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(prepare_native_bundle.platform, "machine", lambda: "arm64")
    releases = [
        _macos_release("v0.20.0", ("x86_64",)),
        _macos_release("v0.19.5", ("arm64", "x86_64")),
    ]

    with pytest.raises(RuntimeError, match="newest stable worker release v0.20.0 is incomplete"):
        prepare_native_bundle._select_worker_release(
            releases,
            system="Darwin",
            allow_preview_fallback=False,
        )


def test_macos_backend_rejects_cross_arch_build(monkeypatch, tmp_path: Path):
    monkeypatch.setattr(prepare_native_bundle.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(prepare_native_bundle.platform, "machine", lambda: "arm64")
    monkeypatch.setattr(prepare_native_bundle, "ROOT", tmp_path)
    monkeypatch.setattr(prepare_native_bundle, "RESOURCE_ROOT", tmp_path / "resources")

    with pytest.raises(RuntimeError, match="matching Python process"):
        prepare_native_bundle._build_backend("x86_64")


@pytest.mark.parametrize("arch", ["arm64", "x86_64"])
def test_macos_backend_creates_architecture_output_directory(
    monkeypatch, tmp_path: Path, arch: str
):
    root = tmp_path / "project"
    resource_root = root / "ui" / "src-tauri" / "resources" / "native"
    (root / "dist").mkdir(parents=True)
    built = root / "dist" / "trussium-agent-harness"
    built.write_text("backend", encoding="utf-8")
    monkeypatch.setattr(prepare_native_bundle.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(prepare_native_bundle.platform, "machine", lambda: arch)
    monkeypatch.setattr(prepare_native_bundle, "ROOT", root)
    monkeypatch.setattr(prepare_native_bundle, "RESOURCE_ROOT", resource_root)
    monkeypatch.setattr(prepare_native_bundle.subprocess, "run", lambda *args, **kwargs: None)

    prepare_native_bundle._build_backend(arch)

    assert (resource_root / "macos" / arch / "trussium-agent-harness").read_text(
        encoding="utf-8"
    ) == "backend"


def test_missing_guided_installer_is_fetched_from_release_tag(tmp_path: Path, monkeypatch):
    root = tmp_path / "trussium-mcp-sandbox"
    root.mkdir()
    calls: list[tuple[str, Path]] = []

    def download(url: str, destination: Path) -> None:
        calls.append((url, destination))
        destination.write_text("#!/bin/sh\n", encoding="utf-8")

    monkeypatch.setattr(prepare_native_bundle, "_download", download)
    installer = prepare_native_bundle._ensure_installer(root, "Linux")

    assert installer.name == "install-worker.sh"
    assert [url for url, _ in calls] == [
        "https://raw.githubusercontent.com/trussiumhq/trussium-mcp-sandbox/060b40103ab5184b9ef62b02c748b0829ac5c02c/scripts/install-worker.sh",
        "https://raw.githubusercontent.com/trussiumhq/trussium-mcp-sandbox/060b40103ab5184b9ef62b02c748b0829ac5c02c/scripts/manage-worker.sh",
        "https://raw.githubusercontent.com/trussiumhq/trussium-mcp-sandbox/060b40103ab5184b9ef62b02c748b0829ac5c02c/scripts/run-update-job.sh",
    ]
    assert installer == root / "install-worker.sh"
    assert all(path.is_file() for _, path in calls)
