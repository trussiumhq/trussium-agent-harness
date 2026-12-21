"""Discovery and trust evaluation for reusable workflows, skills, and commands."""

from __future__ import annotations

import hashlib
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from trussium_agent_harness.store import SkillTrustRecord


BUILTIN_AGENTS: list[dict[str, Any]] = [
    {
        "name": "general",
        "description": "General-purpose coding and computer-use agent",
        "mode": "primary",
    },
    {
        "name": "plan",
        "description": "Read-only planning and architecture agent",
        "mode": "primary",
    },
    {
        "name": "explore",
        "description": "Fast codebase search and exploration subagent",
        "mode": "subagent",
    },
]

BUILTIN_COMMANDS: dict[str, str] = {
    "help": "Show available commands",
    "status": "Show current repository and Git status",
    "model": "Select a model for subsequent runs",
    "settings": "Display shared harness settings",
    "set": "Update a shared harness setting",
    "exit": "Leave the interactive session",
}


@dataclass(frozen=True)
class SkillInfo:
    """Discovered skill metadata with deterministic content digest and origin."""

    name: str
    description: str
    path: str
    sha256: str
    source: str  # "workspace" | "user" | "external"
    source_path: str
    workspace_local: bool


@dataclass(frozen=True)
class CommandInfo:
    """Discovered built-in or custom slash command."""

    name: str
    description: str
    source: str  # "builtin" | "workspace" | "user" | "external"
    path: str = ""
    sha256: str = ""


def compute_sha256(path: Path) -> str:
    """Return the lowercase SHA-256 hex digest of a file's raw bytes."""
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Parse optional YAML-style frontmatter from a markdown file."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text

    end_idx: int | None = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end_idx = idx
            break
    if end_idx is None:
        return {}, text

    meta: dict[str, str] = {}
    for line in lines[1:end_idx]:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or ":" not in stripped:
            continue
        key, val = stripped.split(":", 1)
        clean_key = key.strip().lower()
        clean_val = val.strip()
        if len(clean_val) >= 2 and (
            (clean_val[0] == clean_val[-1] == '"')
            or (clean_val[0] == clean_val[-1] == "'")
        ):
            clean_val = clean_val[1:-1]
        meta[clean_key] = clean_val

    body = "\n".join(lines[end_idx + 1 :])
    return meta, body


def _first_body_line(body: str) -> str:
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        return stripped[:240]
    return ""


def _is_within(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def _skill_search_roots(
    project_root: Path | None,
    *,
    extra_roots: Sequence[Path] | None = None,
    include_user: bool = True,
) -> list[tuple[Path, str]]:
    roots: list[tuple[Path, str]] = []
    if project_root is not None:
        for rel in (".trussium/skills", ".agents/skills", ".claude/skills"):
            roots.append((project_root / rel, "workspace"))
    if include_user:
        home = Path.home()
        for rel in (".trussium/skills", ".agents/skills"):
            roots.append((home / rel, "user"))
    if extra_roots:
        for root in extra_roots:
            source = (
                "workspace"
                if project_root is not None and _is_within(root, project_root)
                else "external"
            )
            roots.append((root, source))
    return roots


def discover_skills(
    project_root: Path | None = None,
    *,
    extra_roots: Sequence[Path] | None = None,
    include_user: bool = True,
) -> list[SkillInfo]:
    """Discover SKILL.md files across workspace, user, and external roots."""
    discovered: list[SkillInfo] = []
    seen_names: set[str] = set()
    seen_paths: set[Path] = set()

    for root, source in _skill_search_roots(
        project_root,
        extra_roots=extra_roots,
        include_user=include_user,
    ):
        if not root.is_dir():
            continue
        for entry in sorted(root.iterdir(), key=lambda p: p.name):
            if not entry.is_dir():
                continue
            skill_md = entry / "SKILL.md"
            if not skill_md.is_file():
                continue
            resolved = skill_md.resolve()
            if resolved in seen_paths:
                continue
            seen_paths.add(resolved)

            raw_bytes = skill_md.read_bytes()
            sha256 = hashlib.sha256(raw_bytes).hexdigest()
            text = raw_bytes.decode("utf-8", errors="replace")
            meta, body = _parse_frontmatter(text)
            name = (meta.get("name") or entry.name).strip()
            if not name or name in seen_names:
                continue
            seen_names.add(name)
            description = (meta.get("description") or _first_body_line(body)).strip()

            discovered.append(
                SkillInfo(
                    name=name,
                    description=description,
                    path=str(resolved),
                    sha256=sha256,
                    source=source,
                    source_path=str(root.resolve()),
                    workspace_local=(source == "workspace"),
                )
            )
    return discovered


def discover_commands(
    project_root: Path | None = None,
    *,
    extra_roots: Sequence[Path] | None = None,
    include_user: bool = True,
) -> list[CommandInfo]:
    """Discover built-in commands and custom markdown slash commands."""
    commands: list[CommandInfo] = [
        CommandInfo(name=k, description=v, source="builtin")
        for k, v in BUILTIN_COMMANDS.items()
    ]
    seen_names: set[str] = set(BUILTIN_COMMANDS.keys())

    roots: list[tuple[Path, str]] = []
    if project_root is not None:
        for rel in (".trussium/commands", ".agents/commands"):
            roots.append((project_root / rel, "workspace"))
    if include_user:
        home = Path.home()
        for rel in (".trussium/commands", ".agents/commands"):
            roots.append((home / rel, "user"))
    if extra_roots:
        for root in extra_roots:
            source = (
                "workspace"
                if project_root is not None and _is_within(root, project_root)
                else "external"
            )
            roots.append((root, source))

    for root, source in roots:
        if not root.is_dir():
            continue
        for md_file in sorted(root.glob("*.md"), key=lambda p: p.name):
            if not md_file.is_file():
                continue
            raw_bytes = md_file.read_bytes()
            sha256 = hashlib.sha256(raw_bytes).hexdigest()
            text = raw_bytes.decode("utf-8", errors="replace")
            meta, body = _parse_frontmatter(text)
            name = (meta.get("name") or md_file.stem).strip().lstrip("/")
            if not name or name in seen_names:
                continue
            seen_names.add(name)
            description = (meta.get("description") or _first_body_line(body)).strip()
            commands.append(
                CommandInfo(
                    name=name,
                    description=description,
                    source=source,
                    path=str(md_file.resolve()),
                    sha256=sha256,
                )
            )
    return commands


def evaluate_skill_trust(
    skill: SkillInfo,
    trust: SkillTrustRecord | None,
) -> dict[str, Any]:
    """Combine discovered skill metadata with persisted trust pin evaluation."""
    data = asdict(skill)
    if trust is None or not trust.trusted:
        data.update(
            {
                "trusted": False,
                "hash_mismatch": False,
                "trust_status": "untrusted",
                "trusted_sha256": None,
                "trusted_at": None,
            }
        )
        return data

    if trust.sha256 != skill.sha256:
        data.update(
            {
                "trusted": False,
                "hash_mismatch": True,
                "trust_status": "hash_mismatch",
                "trusted_sha256": trust.sha256,
                "trusted_at": trust.trusted_at,
            }
        )
        return data

    data.update(
        {
            "trusted": True,
            "hash_mismatch": False,
            "trust_status": "trusted",
            "trusted_sha256": trust.sha256,
            "trusted_at": trust.trusted_at,
        }
    )
    return data
