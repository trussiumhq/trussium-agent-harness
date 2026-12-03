"""Cross-platform CLI for the Trussium agent harness."""

from __future__ import annotations

import argparse
import sys

from trussium_agent_harness.config import ApprovalMode, HarnessConfig, RuntimeTarget
from trussium_agent_harness.loop import AgentHarness
from trussium_agent_harness.server import serve_ui


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="trussium-agent",
        description="Run coding and computer-use tasks against a Trussium runtime.",
    )
    sub = parser.add_subparsers(dest="command", required=True)
    run_cmd = sub.add_parser("run", help="Execute a goal against Trussium + MCP sandbox.")
    run_cmd.add_argument("--goal", required=True, help="Task or objective for the agent.")
    run_cmd.add_argument(
        "--target",
        choices=["local", "kubernetes"],
        default="local",
        help="Default endpoint profile (overridden by TRUSSIUM_URL / MCP_SANDBOX_URL).",
    )
    run_cmd.add_argument("--coding-model", default=None, help="Model for coding/text steps.")
    run_cmd.add_argument("--vision-model", default=None, help="Model for screenshot/vision steps.")
    run_cmd.add_argument(
        "--approval",
        choices=["prompt", "auto", "deny_side_effects"],
        default=None,
        help="Policy for side-effecting coding and browser tools.",
    )
    run_cmd.add_argument("--max-steps", type=int, default=None, help="Maximum agent loop steps.")

    ui_cmd = sub.add_parser("ui", help="Start the local Harness UI and REST/SSE server.")
    ui_cmd.add_argument("--host", default="127.0.0.1", help="Bind host (default 127.0.0.1).")
    ui_cmd.add_argument("--port", type=int, default=8787, help="Bind port (default 8787).")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == "ui":
        serve_ui(host=args.host, port=args.port)
        return 0
    if args.command != "run":
        return 2

    target: RuntimeTarget = args.target
    approval: ApprovalMode | None = args.approval
    config = HarnessConfig.from_env(
        target=target,
        coding_model=args.coding_model,
        vision_model=args.vision_model,
        approval_mode=approval,
        max_steps=args.max_steps,
    )
    harness = AgentHarness(config)
    try:
        result = harness.run(args.goal)
    finally:
        harness.close()

    print(result.final_answer)
    return 0 if result.status == "completed" else 1


if __name__ == "__main__":
    sys.exit(main())
