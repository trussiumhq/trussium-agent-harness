"""Command-line entry point for the Trussium Agent Harness."""

from __future__ import annotations

import argparse
import importlib.metadata
import webbrowser


def _version() -> str:
    try:
        return importlib.metadata.version("trussium-agent-harness")
    except importlib.metadata.PackageNotFoundError:
        return "0+local"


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

    args = parser.parse_args(argv)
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
