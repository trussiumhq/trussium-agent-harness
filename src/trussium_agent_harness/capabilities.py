from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from trussium_agent_harness.loop import filter_switch_candidates

BUILTIN_AGENTS: list[dict[str, str]] = [
    {
        "name": "research",
        "mode": "read-only",
        "description": "Explore codebase and summarize findings using low-cost/local models.",
    },
    {
        "name": "reviewer",
        "mode": "read-only",
        "description": "Review diffs and tests for correctness and regressions.",
    },
    {
        "name": "coder",
        "mode": "workspace-write",
        "description": "Implement changes and run verification tests.",
    },
]

BUILTIN_COMMANDS: dict[str, str] = {
    "goal": "Set a continuous goal to keep pursuing until achieved.",
    "plan": "Run a planning-only turn without editing files.",
    "compact": "Summarize conversation history to free context tokens.",
    "review": "Review current git diff using the reviewer agent.",
    "help": "List available commands, skills, and agents.",
}


@dataclass(frozen=True)
class SkillInfo:
    name: str
    description: str
    path: str


def discover_skills(project_root: Path | None = None) -> list[SkillInfo]:
    """Discover SKILL.md files under .trussium/skills/ in project and home."""
    roots: list[Path] = []
    if project_root is not None:
        roots.append(project_root / ".trussium" / "skills")
    roots.append(Path.home() / ".trussium" / "skills")
    seen: set[str] = set()
    skills: list[SkillInfo] = []
    for root in roots:
        if not root.is_dir():
            continue
        for skill_file in sorted(root.glob("*/SKILL.md")):
            text = skill_file.read_text(encoding="utf-8", errors="ignore")
            name = skill_file.parent.name
            desc = ""
            m_name = re.search(r"^name:\s*(.+)$", text, re.MULTILINE)
            m_desc = re.search(r"^description:\s*(.+)$", text, re.MULTILINE)
            if m_name:
                name = m_name.group(1).strip().strip('"').strip("'")
            if m_desc:
                desc = m_desc.group(1).strip().strip('"').strip("'")
            if name not in seen:
                seen.add(name)
                skills.append(SkillInfo(name=name, description=desc, path=str(skill_file)))
    return skills


def parse_slash_command(text: str) -> tuple[str, str] | None:
    """Parse a leading /command [args] from chat input, or return None."""
    stripped = text.strip()
    if not stripped.startswith("/"):
        return None
    parts = stripped[1:].split(None, 1)
    if not parts:
        return None
    cmd = parts[0].lower()
    args = parts[1].strip() if len(parts) > 1 else ""
    return (cmd, args)


def select_agent_model(
    role: str,
    candidates: list[str],
    routing_profile: str = "balanced",
    allowed_models: list[str] | None = None,
) -> str | None:
    """Select the model for an agent role using policy filtering."""
    pool = filter_switch_candidates(
        candidates, routing_profile=routing_profile, allowed_models=allowed_models
    )
    if not pool:
        return None
    if role in ("research", "reviewer"):
        return pool[0]
    return pool[-1]
