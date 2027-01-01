"""One-command installation and configuration of the local MCP worker."""

from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
import webbrowser
import zipfile
from pathlib import Path

import httpx

SANDBOX_RELEASE_API = "https://api.github.com/repos/trussiumhq/trussium-mcp-sandbox/releases/latest"
HARNESS_URL = "http://127.0.0.1:8787"


def _archive_suffix() -> str:
    system = platform.system()
    machine = platform.machine().lower()
    if system == "Darwin":
        return "macos-11plus-arm64.tar.gz" if machine in {"arm64", "aarch64"} else "macos-11plus-x86_64.tar.gz"
    if system == "Linux":
        if machine not in {"x86_64", "amd64"}:
            raise RuntimeError(f"The local worker installer does not yet support Linux {machine}.")
        return "linux-x86_64.tar.gz"
    if system == "Windows":
        if machine not in {"amd64", "x86_64"}:
            raise RuntimeError(f"The local worker installer does not yet support Windows {machine}.")
        return "windows-x86_64.zip"
    raise RuntimeError(f"The local worker installer does not support {system} ({machine}).")


def _download(url: str, destination: Path) -> None:
    request = urllib.request.Request(url, headers={"Accept": "application/octet-stream", "User-Agent": "Trussium-Agent-Harness"})
    with urllib.request.urlopen(request, timeout=45) as response, destination.open("wb") as target:
        shutil.copyfileobj(response, target)


def _release_archive(destination: Path) -> tuple[str, str]:
    request = urllib.request.Request(SANDBOX_RELEASE_API, headers={"Accept": "application/vnd.github+json", "User-Agent": "Trussium-Agent-Harness"})
    with urllib.request.urlopen(request, timeout=20) as response:
        release = json.load(response)
    if release.get("draft") or release.get("prerelease"):
        raise RuntimeError("The latest Sandbox release is not stable; refusing to install it.")
    suffix = _archive_suffix()
    assets = {asset["name"]: asset for asset in release.get("assets", []) if isinstance(asset, dict) and isinstance(asset.get("name"), str)}
    archive = next((asset for name, asset in assets.items() if name.endswith(suffix)), None)
    if archive is None:
        raise RuntimeError(f"The latest Sandbox release has no worker archive for {platform.system()} ({platform.machine()}).")
    checksum_asset = assets.get(f"{archive['name']}.sha256")
    if checksum_asset is None:
        raise RuntimeError("The worker release does not include the required SHA-256 checksum.")
    _download(str(archive["browser_download_url"]), destination)
    checksum_file = destination.with_suffix(destination.suffix + ".sha256")
    _download(str(checksum_asset["browser_download_url"]), checksum_file)
    checksum_text = checksum_file.read_text(encoding="utf-8", errors="replace")
    expected_match = re.search(r"\b([0-9a-fA-F]{64})\b", checksum_text)
    actual = hashlib.sha256(destination.read_bytes()).hexdigest()
    if expected_match is None or actual.lower() != expected_match.group(1).lower():
        destination.unlink(missing_ok=True)
        raise RuntimeError("The worker archive checksum did not match; the downloaded file was removed.")
    return str(release.get("tag_name", "latest")), str(archive["name"])


def _extract(archive: Path, directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    if archive.name.endswith(".zip"):
        with zipfile.ZipFile(archive) as source:
            for info in source.infolist():
                target = (directory / info.filename).resolve()
                if target != directory.resolve() and directory.resolve() not in target.parents:
                    raise RuntimeError("The worker archive contains a path outside its extraction directory.")
                if (info.external_attr >> 16) & 0o170000 == 0o120000:
                    raise RuntimeError("The worker archive contains an unsupported symbolic link.")
            source.extractall(directory)
    else:
        with tarfile.open(archive, "r:gz") as source:
            members = source.getmembers()
            for member in members:
                target = (directory / member.name).resolve()
                if target != directory.resolve() and directory.resolve() not in target.parents:
                    raise RuntimeError("The worker archive contains a path outside its extraction directory.")
                if member.issym() or member.islnk() or member.isdev():
                    raise RuntimeError("The worker archive contains an unsupported link or device entry.")
            try:
                source.extractall(directory, members=members, filter="data")
            except TypeError:  # Python 3.11.0–3.11.3 do not accept extraction filters.
                source.extractall(directory, members=members)
    roots = [path for path in directory.iterdir() if path.is_dir()]
    root = roots[0] if len(roots) == 1 else directory
    if platform.system() == "Windows":
        installer = root / "install-worker.ps1"
    else:
        installer = root / "install-worker.sh"
    if not installer.is_file():
        raise RuntimeError("The worker release archive is missing its guided installer.")
    return installer


def _verify_worker_binary(installer: Path) -> None:
    root = installer.parent
    executable = "trussium-mcp-sandbox-rs.exe" if platform.system() == "Windows" else "trussium-mcp-sandbox-rs"
    binary = root / executable
    manifest = root / "update-manifest.json"
    public_key_path = root / "update-public-key.txt"
    if not binary.is_file() or not manifest.is_file() or not public_key_path.is_file():
        raise RuntimeError("The worker archive is missing its signed binary verification files.")
    public_key = public_key_path.read_text(encoding="ascii").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", public_key):
        raise RuntimeError("The worker release verification key is malformed.")
    environment = os.environ.copy()
    environment["TRUSSIUM_UPDATE_PUBLIC_KEY"] = public_key
    result = subprocess.run(
        [str(binary), "verify-install", str(manifest), str(binary)],
        cwd=root,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if result.returncode != 0:
        raise RuntimeError("The worker binary failed its signed release verification; it was not installed.")


def _ensure_harness() -> None:
    try:
        with httpx.Client(base_url=HARNESS_URL, timeout=1) as client:
            client.get("/health/live").raise_for_status()
            return
    except httpx.HTTPError:
        pass
    log_dir = Path.home() / ".trussium"
    log_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    log_path = log_dir / "harness.log"
    if getattr(sys, "frozen", False):
        command = [sys.executable, "serve"]
    else:
        command = [sys.executable, "-m", "trussium_agent_harness.cli", "serve"]
    with log_path.open("ab") as log:
        options: dict[str, object] = {"stdout": log, "stderr": subprocess.STDOUT, "cwd": str(Path.home())}
        if os.name == "nt":
            options["creationflags"] = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200) | getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
        else:
            options["start_new_session"] = True
        subprocess.Popen(command, **options)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        try:
            with httpx.Client(base_url=HARNESS_URL, timeout=1) as client:
                client.get("/health/live").raise_for_status()
                return
        except httpx.HTTPError:
            time.sleep(0.25)
    raise RuntimeError(f"Could not start the Harness service. Check {log_path} for details.")


def _read_local_config() -> tuple[str, str]:
    if platform.system() == "Darwin":
        path = Path.home() / "Library/Application Support/Trussium/McpSandbox/node.env"
    elif platform.system() == "Windows":
        path = Path(os.environ.get("APPDATA", Path.home() / "AppData/Roaming")) / "Trussium/McpSandbox/node.env"
    else:
        path = Path.home() / ".config/trussium-mcp-sandbox/node.env"
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        key, separator, value = line.partition("=")
        if separator:
            values[key] = value.strip().strip('"')
    token = values.get("SANDBOX_NODE_TOKEN", "")
    if len(token) < 32:
        raise RuntimeError(f"The worker installer did not create a valid protected credential file: {path}")
    return token, str(path)


def _verify_local_worker(token: str) -> dict[str, object]:
    """Wait for the installed service and verify its token before pairing it."""
    deadline = time.monotonic() + 30
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            with httpx.Client(base_url="http://127.0.0.1:8080", timeout=2) as client:
                response = client.get("/node/info", headers={"Authorization": f"Bearer {token}"})
                if response.status_code == 401:
                    raise RuntimeError("The installed worker rejected its generated credential.")
                response.raise_for_status()
                details = response.json()
                if not isinstance(details, dict) or not isinstance(details.get("capabilities"), list):
                    raise RuntimeError("The installed worker returned an invalid identity response.")
                return details
        except httpx.HTTPError as exc:
            last_error = exc
            time.sleep(0.5)
    raise RuntimeError(f"The worker service did not become ready on 127.0.0.1:8080: {last_error}")


def setup_local_worker() -> int:
    """Install a loopback-only local worker and save its token in Harness settings."""
    bundled_dir = os.environ.get("TRUSSIUM_BUNDLED_WORKER_DIR")
    installer: Path | None = None
    if bundled_dir:
        try:
            existing_token, _ = _read_local_config()
            _verify_local_worker(existing_token)
        except (OSError, RuntimeError, httpx.HTTPError):
            existing_token = ""
        if existing_token:
            version, name = "installed", "local worker"
        else:
            worker_dir = Path(bundled_dir).expanduser().resolve()
            script_name = "install-worker.ps1" if platform.system() == "Windows" else "install-worker.sh"
            candidate = worker_dir / script_name
            if not candidate.is_file():
                raise RuntimeError(f"The native app bundle is missing its local worker installer: {candidate}")
            installer = candidate
            version, name = "bundled", worker_dir.name
    else:
        # An already installed local worker is reused. This makes native app
        # startup idempotent and avoids restarting its service on every launch.
        try:
            existing_token, _ = _read_local_config()
            _verify_local_worker(existing_token)
        except (OSError, RuntimeError, httpx.HTTPError):
            existing_token = ""
        if existing_token:
            installer = None
            version, name = "installed", "local worker"
        else:
            with tempfile.TemporaryDirectory(prefix="trussium-worker-setup-") as temporary:
                work = Path(temporary)
                archive = work / ("worker.zip" if platform.system() == "Windows" else "worker.tar.gz")
                version, name = _release_archive(archive)
                installer = _extract(archive, work / "release")
                _verify_worker_binary(installer)
                print(f"Installing local computer tools from Sandbox {version} ({name}).")
                environment = os.environ.copy()
                environment["TRUSSIUM_INSTALL_LOCAL_ONLY"] = "1"
                if platform.system() == "Windows":
                    command = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(installer)]
                else:
                    command = ["bash", str(installer)]
                subprocess.run(command, cwd=installer.parent, env=environment, check=True)
                # The downloaded temporary release has been installed; do not
                # invoke its installer again after its temporary directory exits.
                installer = None
    if installer is not None:
        _verify_worker_binary(installer)
        print(f"Installing local computer tools from Sandbox {version} ({name}).")
        if not os.environ.get("TRUSSIUM_INSTALL_WORKSPACE"):
            print("The guided installer will ask which workspace the Harness may access.")
        environment = os.environ.copy()
        environment["TRUSSIUM_INSTALL_LOCAL_ONLY"] = "1"
        if platform.system() == "Windows":
            command = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(installer)]
        else:
            command = ["bash", str(installer)]
        subprocess.run(command, cwd=installer.parent, env=environment, check=True)
    token, config_path = _read_local_config()
    _ensure_harness()
    worker = _verify_local_worker(token)
    with httpx.Client(base_url=HARNESS_URL, timeout=10) as client:
        response = client.put("/api/settings", json={"mcp_sandbox_url": "http://127.0.0.1:8080/v1/mcp", "mcp_sandbox_token": token})
        response.raise_for_status()
    print("Local computer tools are installed, running, and connected to this Harness.")
    capabilities = ", ".join(str(item) for item in worker["capabilities"])
    print(f"Verified worker capabilities: {capabilities or 'none'}.")
    if "browser" not in worker["capabilities"]:
        print("Browser control is unavailable. Install Chrome or Chromium, then rerun trussium setup.")
    if "desktop" not in worker["capabilities"]:
        print("Desktop control is unavailable on this worker build or host.")
    print("You can now choose this computer from Run on in a new task.")
    print(f"Protected worker settings: {config_path}")
    if os.environ.get("TRUSSIUM_SETUP_NO_OPEN") != "1":
        webbrowser.open(HARNESS_URL)
    return 0
