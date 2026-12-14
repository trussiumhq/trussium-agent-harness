"""Command-line entry point for the Trussium Agent Harness."""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import os
import platform
import subprocess
import sys
import urllib.request
import webbrowser
from pathlib import Path


def _version() -> str:
    try:
        return importlib.metadata.version("trussium-agent-harness")
    except importlib.metadata.PackageNotFoundError:
        return "0+local"


RELEASE_API = "https://api.github.com/repos/trussiumhq/trussium-agent-harness/releases/latest"


def _asset_suffixes() -> tuple[str, ...]:
    system = platform.system()
    machine = platform.machine().lower()
    if system == "Darwin":
        return ("macos-universal.dmg", "macos.dmg")
    if system == "Windows":
        return ("windows-x64.msi", "windows-x64.exe", "windows.msi", "windows.exe")
    if system == "Linux":
        return ("linux-x64.AppImage", "linux.AppImage", "linux-x64.deb", "linux.deb")
    raise RuntimeError(f"Unsupported desktop platform: {system} ({machine})")


def _download_desktop(download_page: str, *, preview: bool = False) -> int:
    """Download and launch the verified stable installer for this platform."""
    if preview:
        raise RuntimeError("Preview installers are not accepted by the CLI installer")
    request = urllib.request.Request(RELEASE_API, headers={"Accept": "application/vnd.github+json"})
    with urllib.request.urlopen(request, timeout=20) as response:
        release = json.load(response)
    if release.get("draft") or release.get("prerelease"):
        raise RuntimeError("GitHub latest release is not a stable release")
    assets = {asset["name"]: asset for asset in release.get("assets", [])}
    selected = next((assets[name] for name in assets if name.endswith(_asset_suffixes())), None)
    if selected is None:
        raise RuntimeError("No verified desktop installer is published for this platform yet")
    downloads = Path.home() / "Downloads"
    downloads.mkdir(parents=True, exist_ok=True)
    destination = downloads / selected["name"]
    urllib.request.urlretrieve(selected["browser_download_url"], destination)
    checksum = assets.get("SHA256SUMS") or assets.get("checksums.txt")
    if checksum:
        with urllib.request.urlopen(checksum["browser_download_url"], timeout=20) as response:
            lines = response.read().decode().splitlines()
        expected = next((line.split()[0] for line in lines if selected["name"] in line), None)
        if expected:
            actual = hashlib.sha256(destination.read_bytes()).hexdigest()
            if actual.lower() != expected.lower():
                destination.unlink(missing_ok=True)
                raise RuntimeError("Installer checksum verification failed")
    print(f"Downloaded {release['tag_name']} installer to {destination}")
    system = platform.system()
    if system == "Darwin":
        subprocess.run(["open", str(destination)], check=True)
    elif system == "Windows":
        os_startfile = getattr(os, "startfile", None)
        if os_startfile:
            os_startfile(str(destination))
        else:
            subprocess.run(["cmd", "/c", "start", "", str(destination)], check=True)
    else:
        if destination.suffix == ".AppImage":
            destination.chmod(0o755)
            subprocess.Popen([str(destination)])
        else:
            subprocess.Popen(["xdg-open", str(destination)])
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="trussium",
        description="Run the local Trussium Agent Harness service.",
    )
    parser.add_argument("--version", action="version", version=_version())
    subparsers = parser.add_subparsers(dest="command")

    serve = subparsers.add_parser("serve", help="serve the web harness locally")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8787)

    desktop = subparsers.add_parser(
        "desktop",
        help="open the native desktop download page",
    )
    desktop.add_argument(
        "--download-page",
        default="https://trussiumhq.com/download",
        help="URL for the platform installer downloads",
    )
    desktop.add_argument("action", nargs="?", choices=("install",), help="install the native app")
    desktop.add_argument("--preview", action="store_true", help=argparse.SUPPRESS)

    args = parser.parse_args(argv)
    if args.command == "desktop" and args.action == "install":
        return _download_desktop(args.download_page, preview=args.preview)
    if args.command == "desktop":
        print(
            "The desktop app is distributed as a native installer (DMG, MSI, AppImage, or DEB)."
        )
        print(f"Opening {args.download_page}")
        webbrowser.open(args.download_page)
        return 0

    # Treat no command as the most useful local-first behavior.
    from trussium_agent_harness.server import serve_ui

    serve_ui(host=getattr(args, "host", "127.0.0.1"), port=getattr(args, "port", 8787))
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
