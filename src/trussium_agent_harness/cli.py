"""Command-line entry point for the Trussium Agent Harness."""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path
import textwrap
from getpass import getpass

import httpx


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


def _checksum_names() -> tuple[str, ...]:
    system = platform.system().lower()
    return (f"SHA256SUMS-{system}.txt", "SHA256SUMS", "checksums.txt")


def _expected_sha256(lines: list[str], asset_name: str) -> str | None:
    for line in lines:
        parts = line.strip().split(None, 1)
        if len(parts) != 2:
            continue
        digest, name = parts[0], parts[1].lstrip("*").strip()
        if name == asset_name or Path(name).name == asset_name:
            if re.fullmatch(r"[0-9a-fA-F]{64}", digest):
                return digest.lower()
            return None
    return None


def _download_desktop(download_page: str, *, preview: bool = False) -> int:
    """Download and launch the verified stable installer for this platform."""
    if preview:
        raise RuntimeError("Preview installers are not accepted by the CLI installer")
    request = urllib.request.Request(
        RELEASE_API,
        headers={"Accept": "application/vnd.github+json", "User-Agent": "Trussium-Agent-Harness"},
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        release = json.load(response)
    if release.get("draft") or release.get("prerelease"):
        raise RuntimeError("GitHub latest release is not a stable release")
    assets = {asset["name"]: asset for asset in release.get("assets", [])}
    selected = next((assets[name] for name in assets if name.endswith(_asset_suffixes())), None)
    if selected is None:
        raise RuntimeError("No verified desktop installer is published for this platform yet")
    checksum = next((assets[name] for name in _checksum_names() if name in assets), None)
    if checksum is None:
        raise RuntimeError("Desktop release is missing the required SHA-256 checksum manifest")
    checksum_request = urllib.request.Request(
        checksum["browser_download_url"],
        headers={"Accept": "text/plain", "User-Agent": "Trussium-Agent-Harness"},
    )
    with urllib.request.urlopen(checksum_request, timeout=20) as response:
        lines = response.read().decode("utf-8", errors="replace").splitlines()
    expected = _expected_sha256(lines, selected["name"])
    if expected is None:
        raise RuntimeError(f"Checksum manifest does not include a valid SHA-256 entry for {selected['name']}")
    downloads = Path.home() / "Downloads"
    downloads.mkdir(parents=True, exist_ok=True)
    destination = downloads / selected["name"]
    asset_request = urllib.request.Request(
        selected["browser_download_url"],
        headers={"Accept": "application/octet-stream", "User-Agent": "Trussium-Agent-Harness"},
    )
    try:
        with urllib.request.urlopen(asset_request, timeout=60) as response, destination.open("wb") as target:
            shutil.copyfileobj(response, target)
        actual = hashlib.sha256(destination.read_bytes()).hexdigest()
        if actual.lower() != expected:
            destination.unlink(missing_ok=True)
            raise RuntimeError("Installer checksum verification failed")
    except Exception:
        destination.unlink(missing_ok=True)
        raise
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


def _repository_context() -> str:
    """Return compact Git context so terminal prompts are repository-aware."""
    root = Path.cwd()
    try:
        branch = subprocess.run(
            ["git", "branch", "--show-current"], capture_output=True, text=True, check=True
        ).stdout.strip() or "detached HEAD"
        status = subprocess.run(
            ["git", "status", "--short"], capture_output=True, text=True, check=True
        ).stdout.strip()
        files = "\n".join(status.splitlines()[:30]) or "clean"
        return f"[Repository context]\nPath: {root}\nBranch: {branch}\nChanges:\n{files}"
    except (OSError, subprocess.CalledProcessError):
        return f"[Working directory]\nPath: {root}"


_SECRET_SETTINGS = {"gemini_api_key", "openai_api_key", "anthropic_api_key", "cf_api_token", "mcp_sandbox_token"}
_CONFIGURED_FLAGS = {
    "gemini_api_key_configured": "gemini_api_key",
    "openai_api_key_configured": "openai_api_key",
    "anthropic_api_key_configured": "anthropic_api_key",
    "cf_api_token_configured": "cf_api_token",
    "mcp_sandbox_token_configured": "mcp_sandbox_token",
}
_WRITABLE_SETTINGS = {
    "trussium_url", "mcp_sandbox_url", "mcp_sandbox_token", "coding_model",
    "vision_model", "fallback_model", "gemini_api_key", "openai_api_key",
    "anthropic_api_key", "cf_account_id", "cf_api_token", "desktop_backend",
    "screenshot_max_dim", "approval_mode",
}


def _display_settings(settings: dict[str, object]) -> str:
    lines = []
    for key in sorted(settings):
        value = settings[key]
        if key in _CONFIGURED_FLAGS:
            lines.append(f"{_CONFIGURED_FLAGS[key]}={'configured' if value else 'not configured'}")
            continue
        elif key in _SECRET_SETTINGS:
            value = "configured" if value else "not configured"
        lines.append(f"{key}={value}")
    return "\n".join(lines)


def _get_settings(client: httpx.Client) -> dict[str, object]:
    response = client.get("/api/settings")
    response.raise_for_status()
    return response.json()


def _update_setting(client: httpx.Client, key: str, value: str) -> dict[str, object]:
    if key not in _WRITABLE_SETTINGS:
        raise ValueError(f"Unknown setting: {key}")
    parsed_value: object = int(value) if key == "screenshot_max_dim" else value
    response = client.put("/api/settings", json={key: parsed_value})
    response.raise_for_status()
    return response.json()


def _fleet_nodes(client: httpx.Client, *, health: bool = False) -> list[dict[str, object]]:
    response = client.get("/api/nodes/health" if health else "/api/nodes")
    response.raise_for_status()
    payload = response.json()
    nodes = payload.get("nodes", []) if isinstance(payload, dict) else []
    return [node for node in nodes if isinstance(node, dict)]


def _display_fleet_nodes(nodes: list[dict[str, object]]) -> int:
    if not nodes:
        print("No fleet computers are registered.")
        return 0
    for node in nodes:
        node_id = str(node.get("node_id") or "unknown")
        hostname = str(node.get("hostname") or "hostname unavailable")
        state = str(node.get("connection_state") or ("connected" if node.get("online") else "offline"))
        endpoint = str(node.get("mcp_url") or "endpoint unavailable")
        capabilities = node.get("capabilities") or []
        if not isinstance(capabilities, list):
            capabilities = []
        print(f"{node_id} · {hostname} · {state} · {endpoint}")
        if capabilities:
            print(f"  capabilities: {', '.join(str(value) for value in capabilities)}")
    return 0


def _fleet_command(args: argparse.Namespace) -> int:
    base_url = args.url.rstrip("/")
    with httpx.Client(base_url=base_url, timeout=30.0) as client:
        try:
            client.get("/health/live").raise_for_status()
        except httpx.HTTPError as exc:
            raise RuntimeError(f"Harness is not reachable at {base_url}: {exc}") from exc

        if args.fleet_action == "discover":
            response = client.get(
                "/api/nodes/discovered",
                params={"timeout_seconds": args.timeout},
            )
            response.raise_for_status()
            payload = response.json()
            nodes = payload.get("nodes", []) if isinstance(payload, dict) else []
            if not nodes:
                print("No Sandbox advertisements found. Discovery is local-link only; try manual Fleet setup if multicast is blocked.")
                return 0
            print("Discovered records are unauthenticated hints; pairing or registration is always explicit.")
            for node in nodes:
                capabilities = node.get("capabilities") or []
                if not isinstance(capabilities, list):
                    capabilities = []
                print(
                    f"{node.get('node_id', 'unknown')} · {node.get('hostname', 'hostname unavailable')} · "
                    f"{node.get('endpoint', 'endpoint unavailable')} · "
                    f"capabilities: {', '.join(str(value) for value in capabilities) or 'not reported'}"
                )
            return 0

        if args.fleet_action == "list":
            return _display_fleet_nodes(_fleet_nodes(client))
        if args.fleet_action == "status":
            return _display_fleet_nodes(_fleet_nodes(client, health=True))
        if args.fleet_action == "update-status":
            encoded_node_id = urllib.parse.quote(args.node_id, safe="")
            response = client.get(f"/api/nodes/{encoded_node_id}/updates/status")
            response.raise_for_status()
            status = response.json()
            if not isinstance(status, dict):
                raise RuntimeError("Harness returned an invalid update status payload.")
            print(
                f"{status.get('node_id', args.node_id)} · version {status.get('version', 'unknown')} · "
                f"target {status.get('target', 'unknown')} · policy {status.get('policy', 'unknown')} · "
                f"{status.get('state', 'unknown')} · "
                f"remote activation {status.get('remote_activation', 'unavailable')}"
            )
            update = status.get("update")
            if isinstance(update, dict):
                summary = " · ".join(
                    str(update[key]) for key in ("version", "state", "progress") if key in update
                )
                if summary:
                    print(f"  current update: {summary}")
            return 0
        if args.fleet_action == "update":
            if not args.confirm:
                raise RuntimeError("Worker updates require explicit confirmation via --confirm.")
            encoded_node_id = urllib.parse.quote(args.node_id, safe="")
            response = client.post(
                f"/api/nodes/{encoded_node_id}/updates", json={"confirm": True}
            )
            response.raise_for_status()
            result = response.json()
            if not isinstance(result, dict):
                raise RuntimeError("Harness returned an invalid update response.")
            print(
                f"Update queued for {result.get('node_id', args.node_id)}: "
                f"{result.get('version', 'unknown')} "
                f"({result.get('state', 'queued')}, id {result.get('update_id', 'unknown')})."
            )
            return 0
        if args.fleet_action == "test":
            nodes = _fleet_nodes(client, health=True)
            node = next((item for item in nodes if item.get("node_id") == args.node_id), None)
            if node is None:
                raise RuntimeError(f"Fleet node {args.node_id!r} is not registered.")
            state = str(node.get("connection_state") or ("connected" if node.get("online") else "offline"))
            print(f"{args.node_id}: {state}")
            return 0 if node.get("online") else 1
        if args.fleet_action == "disconnect":
            encoded_node_id = urllib.parse.quote(args.node_id, safe="")
            response = client.delete(f"/api/nodes/{encoded_node_id}")
            response.raise_for_status()
            print(f"Disconnected {args.node_id}; its Harness registration and saved credentials were removed.")
            return 0
        if args.fleet_action == "pair":
            response = client.get(
                "/api/nodes/discovered",
                params={"timeout_seconds": args.timeout},
            )
            response.raise_for_status()
            payload = response.json()
            nodes = payload.get("nodes", []) if isinstance(payload, dict) else []
            node = next((item for item in nodes if item.get("node_id") == args.node_id), None)
            if node is None:
                raise RuntimeError(
                    f"Node {args.node_id!r} was not discovered. Run 'trussium fleet discover' and check local-link mDNS/firewall access."
                )
            print(
                f"Pairing selected node {node.get('node_id')} at {node.get('hostname')} "
                f"({node.get('endpoint')}). Discovery is not trust."
            )
            print("Pairing requires HTTPS with a system-trusted certificate matching the endpoint hostname.")
            code = getpass("One-time code shown on the Sandbox computer: ").strip()
            if not code:
                raise RuntimeError("A one-time pairing code is required.")
            response = client.post(
                "/api/nodes/discovered/pair",
                json={
                    "node_id": node.get("node_id"),
                    "hostname": node.get("hostname"),
                    "mcp_url": node.get("endpoint"),
                    "code": code,
                    "tags": node.get("tags") or [],
                },
            )
            response.raise_for_status()
            paired = response.json().get("node", {})
            print(
                f"Paired and authenticated {paired.get('node_id', args.node_id)}. "
                "It was not selected as a run target."
            )
            return 0

    raise RuntimeError(f"Unsupported fleet action: {args.fleet_action}")


def _chat(base_url: str, *, project_id: str | None, model: str | None) -> int:
    """Run a small terminal UI over the same run/session APIs as the web app."""
    base_url = base_url.rstrip("/")
    with httpx.Client(base_url=base_url, timeout=30.0) as client:
        try:
            client.get("/health/live").raise_for_status()
        except httpx.HTTPError as exc:
            raise RuntimeError(f"Harness is not reachable at {base_url}: {exc}") from exc
        session = client.post(
            "/api/sessions", json={"project_id": project_id, "title": Path.cwd().name}
        )
        session.raise_for_status()
        session_id = session.json()["id"]
        print(f"Trussium terminal · session {session_id[:8]} · {Path.cwd()}")
        print("Commands: /help, /status, /settings, /set KEY VALUE, /model <name>, /exit")
        selected_model = model
        while True:
            try:
                prompt = input("\nYou › ").strip()
            except (EOFError, KeyboardInterrupt):
                print()
                return 0
            if not prompt:
                continue
            if prompt in {"/exit", "/quit"}:
                return 0
            if prompt == "/help":
                print("Commands: /help, /status, /settings, /set KEY VALUE, /model <name>, /exit")
                continue
            if prompt == "/status":
                print(_repository_context())
                continue
            if prompt == "/settings":
                print(_display_settings(_get_settings(client)))
                continue
            if prompt.startswith("/set "):
                parts = prompt.split(None, 2)
                if len(parts) < 3:
                    print("Usage: /set KEY VALUE")
                    continue
                try:
                    _update_setting(client, parts[1], parts[2])
                    print(f"Updated {parts[1]} (synced with the web UI).")
                except (ValueError, httpx.HTTPError) as exc:
                    print(f"Could not update setting: {exc}")
                continue
            if prompt.startswith("/model "):
                selected_model = prompt.split(None, 1)[1].strip() or None
                print(f"Model: {selected_model or 'harness default'}")
                continue
            goal = textwrap.dedent(f"""\
                {prompt}

                {_repository_context()}
                Work in the current repository when the task requires file or Git changes.
                Ask for approval before destructive commands or external side effects.
            """)
            payload = {"goal": goal, "session_id": session_id, "project_id": project_id}
            if selected_model:
                payload["coding_model"] = selected_model
            run = client.post("/api/runs", json=payload)
            run.raise_for_status()
            run_id = run.json()["id"]
            print("\nTrussium is working…")
            with client.stream("GET", f"/api/runs/{run_id}/events", timeout=None) as stream:
                for line in stream.iter_lines():
                    if not line.startswith("data: "):
                        continue
                    raw_event = line[6:].strip()
                    if not raw_event or raw_event == "[DONE]":
                        continue
                    try:
                        event = json.loads(raw_event)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(event, dict):
                        continue
                    kind = event.get("type")
                    if kind == "approval_required":
                        answer = input(
                            f"Approve tool {event.get('tool', 'unknown')}? [y/N] "
                        ).strip().lower()
                        client.post(
                            f"/api/runs/{run_id}/approve",
                            json={"approved": answer in {"y", "yes"}},
                        ).raise_for_status()
                    elif kind in {"progress", "step", "status"}:
                        message = event.get("message") or event.get("text")
                        if message:
                            print(f"  {message}")
                    elif kind == "error":
                        print(f"Error: {event.get('message', 'run failed')}")
            messages = client.get(f"/api/sessions/{session_id}/messages")
            messages.raise_for_status()
            assistant = [m for m in messages.json() if m.get("role") == "assistant"]
            if assistant:
                print(f"\n{assistant[-1].get('content', '')}")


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

    chat = subparsers.add_parser(
        "chat",
        help="interactive terminal UI for the current repository",
    )
    chat.add_argument("--url", default="http://127.0.0.1:8787", help="harness service URL")
    chat.add_argument("--project-id", default=None)
    chat.add_argument("--model", default=None, help="model override for this terminal session")

    config = subparsers.add_parser("config", help="read or update shared harness settings")
    config.add_argument("action", choices=("show", "set", "clear"))
    config.add_argument("key", nargs="?")
    config.add_argument("value", nargs="?")
    config.add_argument("--url", default="http://127.0.0.1:8787")

    fleet = subparsers.add_parser(
        "fleet", help="discover and manage explicitly paired worker computers"
    )
    fleet.add_argument("--url", default="http://127.0.0.1:8787")
    fleet_actions = fleet.add_subparsers(dest="fleet_action", required=True)
    discover = fleet_actions.add_parser("discover", help="list unauthenticated local mDNS advertisements")
    discover.add_argument("--timeout", type=float, default=1.5)
    fleet_actions.add_parser("list", help="list registered worker computers")
    fleet_actions.add_parser("status", help="refresh and show registered worker health")
    update_status = fleet_actions.add_parser("update-status", help="show one worker's authenticated update state")
    update_status.add_argument("node_id")
    update_worker = fleet_actions.add_parser("update", help="relay and start the latest signed worker update")
    update_worker.add_argument("node_id")
    update_worker.add_argument("--confirm", action="store_true", help="explicitly approve restarting this worker")
    pair = fleet_actions.add_parser("pair", help="pair one discovered worker using a local one-time code")
    pair.add_argument("node_id")
    pair.add_argument("--timeout", type=float, default=1.5)
    test = fleet_actions.add_parser("test", help="test one registered worker connection")
    test.add_argument("node_id")
    disconnect = fleet_actions.add_parser("disconnect", help="remove a worker registration and its saved credentials")
    disconnect.add_argument("node_id")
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

    subparsers.add_parser(
        "setup",
        help="install and connect the local computer-tools worker",
        description=(
            "Set up the local Trussium MCP Sandbox worker and connect it to this Harness. "
            "No environment variables or copied credentials are required."
        ),
    )

    args = parser.parse_args(argv)
    if args.command == "chat":
        return _chat(args.url, project_id=args.project_id, model=args.model)
    if args.command == "config":
        with httpx.Client(base_url=args.url.rstrip("/"), timeout=30.0) as client:
            if args.action == "show":
                print(_display_settings(_get_settings(client)))
                return 0
            if args.action == "clear":
                if args.key not in _SECRET_SETTINGS:
                    parser.error("config clear requires a secret setting key")
                response = client.put("/api/settings", json={"clear_secret_fields": [args.key]})
                response.raise_for_status()
                print(f"Cleared {args.key}; the web UI will use the same setting.")
                return 0
            if not args.key:
                parser.error("config set requires a setting key")
            value = args.value
            if args.key in _SECRET_SETTINGS and value is None:
                value = getpass(f"Value for {args.key}: ")
            if value is None:
                parser.error("config set requires a value")
            _update_setting(client, args.key, value)
            print(f"Updated {args.key}; the web UI will use the same value.")
            return 0
    if args.command == "fleet":
        try:
            return _fleet_command(args)
        except httpx.HTTPStatusError as exc:
            detail = "Fleet request failed."
            try:
                payload = exc.response.json()
                if isinstance(payload, dict) and isinstance(payload.get("detail"), str):
                    detail = payload["detail"]
            except (ValueError, TypeError):
                pass
            print(f"Fleet error: {detail}", file=sys.stderr)
            return 2
        except (httpx.HTTPError, RuntimeError) as exc:
            print(f"Fleet error: {exc}", file=sys.stderr)
            return 2
    if args.command == "desktop" and args.action == "install":
        return _download_desktop(args.download_page, preview=args.preview)
    if args.command == "setup":
        from trussium_agent_harness.local_setup import setup_local_worker

        try:
            return setup_local_worker()
        except (httpx.HTTPError, OSError, RuntimeError, subprocess.CalledProcessError) as exc:
            print(f"Setup failed: {exc}", file=sys.stderr)
            return 2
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
