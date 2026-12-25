#!/usr/bin/env python3
"""Build the packaged Harness backend and stage a verified Sandbox worker."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from urllib.parse import quote
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
RESOURCE_ROOT = ROOT / "ui" / "src-tauri" / "resources" / "native"
RELEASE_API = "https://api.github.com/repos/trussiumhq/trussium-mcp-sandbox/releases"
RELEASES_API = f"{RELEASE_API}?per_page=30"
RELEASE_RAW = "https://raw.githubusercontent.com/trussiumhq/trussium-mcp-sandbox"
# v0.18.1 predates the worker service installers. Until a stable worker
# release includes them, use the reviewed source revision from sandbox PR #83.
WORKER_INSTALLER_REF = "060b40103ab5184b9ef62b02c748b0829ac5c02c"


def _request(url: str, accept: str, *, authenticate: bool = False) -> urllib.request.Request:
    headers = {"Accept": accept, "User-Agent": "Trussium-Agent-Harness-Build"}
    if authenticate:
        token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
        if token:
            headers["Authorization"] = f"Bearer {token}"
    return urllib.request.Request(url, headers=headers)


def _download(url: str, path: Path) -> None:
    with urllib.request.urlopen(_request(url, "application/octet-stream"), timeout=90) as response:
        path.write_bytes(response.read())


def _verify_checksum(archive: Path, checksum: Path) -> None:
    text = checksum.read_text(encoding="utf-8", errors="replace")
    expected = text.split()[0].lower()
    actual = hashlib.sha256(archive.read_bytes()).hexdigest()
    if len(expected) != 64 or actual != expected:
        raise RuntimeError(f"Worker archive checksum verification failed: {archive.name}")


def _checksum_asset_name(archive_name: str) -> str:
    """Return the sidecar name used by MCP Sandbox release assets."""
    if archive_name.endswith((".tar.gz", ".zip")):
        return f"{archive_name}.sha256"
    raise RuntimeError(f"Unsupported worker archive format: {archive_name}")


def _select_worker_asset(
    assets: dict[str, dict[str, object]],
    suffix: str,
    *,
    system: str,
    allow_preview_fallback: bool,
) -> dict[str, object] | None:
    asset = next((asset for name, asset in assets.items() if name.endswith(suffix)), None)
    if asset is None and system == "Darwin" and allow_preview_fallback:
        return next(
            (asset for name, asset in assets.items() if name.endswith("macos-universal.tar.gz")),
            None,
        )
    return asset


def _archive_root(directory: Path) -> Path:
    roots = [path for path in directory.iterdir() if path.is_dir()]
    return roots[0] if len(roots) == 1 else directory


def _ensure_installer(root: Path, system: str) -> Path:
    suffix = ".ps1" if system == "Windows" else ".sh"
    names = [f"install-worker{suffix}", f"manage-worker{suffix}", f"run-update-job{suffix}"]
    source_ref = quote(WORKER_INSTALLER_REF, safe="")
    for name in names:
        destination = root / name
        if destination.is_file() and destination.stat().st_size:
            continue
        url = f"{RELEASE_RAW}/{source_ref}/scripts/{name}"
        _download(url, destination)
        if not destination.is_file() or destination.stat().st_size == 0:
            raise RuntimeError(f"The worker release does not include required setup file: {name}.")
    return root / names[0]


def _worker_assets() -> list[tuple[str, str]]:
    system = platform.system()
    machine = platform.machine().lower()
    if system == "Darwin":
        return [
            ("macos-11plus-arm64.tar.gz", "arm64"),
            ("macos-11plus-x86_64.tar.gz", "x86_64"),
        ]
    if system == "Linux" and machine in {"x86_64", "amd64"}:
        return [("linux-x86_64.tar.gz", "linux-x86_64")]
    if system == "Windows" and machine in {"amd64", "x86_64"}:
        return [("windows-x86_64.zip", "windows-x86_64")]
    raise RuntimeError(f"Native packaging is not configured for {system} ({machine}).")


def _select_worker_release(
    releases: list[dict[str, object]],
    *,
    system: str,
    allow_preview_fallback: bool,
) -> tuple[dict[str, object], dict[str, dict[str, object]]]:
    """Pick a complete worker release appropriate for the packaging context.

    Sandbox releases can be published before a platform package is available
    (for example, when native macOS arm64 package validation fails). Selecting
    `/releases/latest` in that state makes preview validation fail or, worse,
    encourages mixing worker versions across architectures. Preview validation
    may use a prior complete release; production release packaging must use the
    newest stable release and fail clearly if it is incomplete.
    """
    required_suffixes = [suffix for suffix, _ in _worker_assets()]
    stable_releases = [
        release for release in releases if not release.get("draft") and not release.get("prerelease")
    ]
    candidates = stable_releases if allow_preview_fallback else stable_releases[:1]
    for release in candidates:
        assets = {
            asset["name"]: asset
            for asset in release.get("assets", [])
            if isinstance(asset, dict) and isinstance(asset.get("name"), str)
        }
        selected = [
            _select_worker_asset(
                assets,
                suffix,
                system=system,
                allow_preview_fallback=allow_preview_fallback,
            )
            for suffix in required_suffixes
        ]
        if any(asset is None for asset in selected):
            continue
        if any(_checksum_asset_name(asset["name"]) not in assets for asset in selected if asset):
            continue
        if allow_preview_fallback and stable_releases and release is not stable_releases[0]:
            print(
                "CI preview validation only: newest stable worker release "
                f"{stable_releases[0].get('tag_name', '<unknown>')} is incomplete; "
                f"using complete release {release.get('tag_name', '<unknown>')}."
            )
        return release, assets
    latest_tag = stable_releases[0].get("tag_name", "<unknown>") if stable_releases else "none"
    wanted = ", ".join(required_suffixes)
    context = "preview" if allow_preview_fallback else "production release"
    raise RuntimeError(
        f"The newest stable worker release {latest_tag} is incomplete for {context} packaging; "
        f"required archives and checksums: {wanted}. Publish a complete Sandbox release first."
    )


def _stage_worker(*, allow_preview_fallback: bool = False) -> None:
    system = platform.system()
    url = RELEASES_API if allow_preview_fallback else f"{RELEASE_API}/latest"
    with urllib.request.urlopen(
        _request(url, "application/vnd.github+json", authenticate=True), timeout=30
    ) as response:
        payload = json.load(response)
    releases = payload if allow_preview_fallback else [payload]
    release, assets = _select_worker_release(
        releases,
        system=system,
        allow_preview_fallback=allow_preview_fallback,
    )
    print(f"Using complete MCP Sandbox worker release {release.get('tag_name', '<unknown>')}.")
    destination_root = RESOURCE_ROOT / "mcp-sandbox"
    shutil.rmtree(destination_root, ignore_errors=True)
    destination_root.mkdir(parents=True, exist_ok=True)

    # Import only the archive extractor. The installed worker verifies the
    # signed update manifest again on first launch, on the target architecture.
    from trussium_agent_harness.local_setup import _extract

    for suffix, label in _worker_assets():
        archive_asset = _select_worker_asset(
            assets,
            suffix,
            system=system,
            allow_preview_fallback=allow_preview_fallback,
        )
        if archive_asset is not None and not any(name.endswith(suffix) for name in assets):
            # Preview validation may use the stable universal macOS worker
            # while the Sandbox PR is waiting for its signed per-architecture
            # release. This path is never used by release packaging, which
            # calls _stage_worker without the legacy flag.
            print(
                "CI validation only: using the universal legacy macOS worker "
                f"for the {label} bundle slice."
            )
        if archive_asset is None:
            raise RuntimeError(f"The worker release has no archive ending in {suffix}.")
        checksum_asset = assets.get(_checksum_asset_name(archive_asset["name"]))
        if checksum_asset is None:
            raise RuntimeError(f"The worker release has no checksum for {archive_asset['name']}.")
        with tempfile.TemporaryDirectory(prefix="trussium-native-worker-") as temporary:
            work = Path(temporary)
            archive = work / archive_asset["name"]
            checksum = work / f"{archive_asset['name']}.sha256"
            _download(archive_asset["browser_download_url"], archive)
            _download(checksum_asset["browser_download_url"], checksum)
            _verify_checksum(archive, checksum)
            extracted = work / "extracted"
            try:
                installer = _extract(archive, extracted)
            except RuntimeError as exc:
                if "missing its guided installer" not in str(exc):
                    raise
                # Older worker archives may contain the daemon and signed
                # update metadata but omit service installers. Retrieve the
                # reviewed, pinned helper scripts rather than a floating ref.
                installer = _ensure_installer(
                    _archive_root(extracted), system
                )
            expected_binary = "trussium-mcp-sandbox-rs.exe" if system == "Windows" else "trussium-mcp-sandbox-rs"
            required_files = [installer, installer.parent / expected_binary]
            if system == "Darwin" and archive_asset["name"].endswith("macos-universal.tar.gz"):
                subprocess.run(
                    ["lipo", str(installer.parent / expected_binary), "-verify_arch", "x86_64", "arm64"],
                    check=True,
                    capture_output=True,
                    text=True,
                )
            update_files = [installer.parent / "update-manifest.json", installer.parent / "update-public-key.txt"]
            for required in required_files:
                if not required.is_file():
                    raise RuntimeError(f"The worker release is missing a required native bundle file: {required.name}")
            missing_update_files = [path.name for path in update_files if not path.is_file()]
            if len(missing_update_files) == 1:
                raise RuntimeError(
                    "The worker release has incomplete signed update metadata: "
                    + ", ".join(missing_update_files)
                )
            if missing_update_files and not allow_preview_fallback:
                raise RuntimeError(
                    "The worker release is missing signed update metadata: "
                    + ", ".join(missing_update_files)
                )
            if missing_update_files:
                print(
                    "CI validation only: packaging the legacy worker without "
                    "auto-update metadata (" + ", ".join(missing_update_files) + ")."
                )
            shutil.copytree(installer.parent, destination_root / label)


def _build_backend(backend_arch: str | None = None) -> None:
    system = platform.system()
    if system == "Darwin":
        machine = platform.machine().lower()
        current_arch = "arm64" if machine in {"arm64", "aarch64"} else "x86_64" if machine in {"x86_64", "amd64"} else machine
        backend_arch = backend_arch or current_arch
        if backend_arch not in {"arm64", "x86_64"} or backend_arch != current_arch:
            raise RuntimeError(
                f"Build the {backend_arch} backend with a matching Python process; "
                f"this process is {current_arch}."
            )
    binary_name = "trussium-agent-harness.exe" if os.name == "nt" else "trussium-agent-harness"
    output = (
        RESOURCE_ROOT / "macos" / backend_arch / binary_name
        if system == "Darwin"
        else RESOURCE_ROOT / binary_name
    )
    RESOURCE_ROOT.mkdir(parents=True, exist_ok=True)
    command = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--clean",
        "--noconfirm",
        "--onefile",
        "--name",
        "trussium-agent-harness",
        "--paths",
        str(ROOT / "src"),
        "--collect-all",
        "trussium_agent_harness",
        # Keyring selects platform backends via entry points at runtime, so
        # PyInstaller cannot infer them from the lazy credential-store import.
        "--collect-all",
        "keyring",
        str(ROOT / "src" / "trussium_agent_harness" / "cli.py"),
    ]
    subprocess.run(command, cwd=ROOT, check=True)
    built = ROOT / "dist" / binary_name
    if not built.is_file():
        raise RuntimeError(f"PyInstaller did not create the backend executable: {built}")
    subprocess.run([str(built), "--version"], cwd=ROOT, check=True)
    output.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(built, output)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backend-arch", choices=("arm64", "x86_64"))
    parser.add_argument("--backend-only", action="store_true")
    parser.add_argument("--worker-only", action="store_true")
    parser.add_argument(
        "--allow-preview-worker-fallback",
        action="store_true",
        help="Allow CI previews to use the newest older stable release with complete platform archives.",
    )
    args = parser.parse_args()
    if args.backend_only and args.worker_only:
        parser.error("--backend-only and --worker-only cannot be combined")
    if args.backend_only and args.backend_arch is None and platform.system() == "Darwin":
        parser.error("macOS backend-only builds require --backend-arch")
    if not args.worker_only:
        _build_backend(args.backend_arch)
    if not args.backend_only:
        _stage_worker(allow_preview_fallback=args.allow_preview_worker_fallback)
    print(f"Prepared native backend and worker resources in {RESOURCE_ROOT}")


if __name__ == "__main__":
    main()
