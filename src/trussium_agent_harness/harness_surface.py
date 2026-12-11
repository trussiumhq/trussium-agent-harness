"""Editable per-project harness surface and persistent cross-task lessons."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path


@dataclass(slots=True)
class HarnessSurfaceSnapshot:
    instructions: str
    guardrails: str
    lessons: str


class HarnessSurface:
    """Manages editable .trussium/{instructions,guardrails,lessons}.md files."""

    def __init__(self, project_root: Path) -> None:
        self.root = Path(project_root)
        self.dir = self.root / ".trussium"

    def _read(self, filename: str) -> str:
        path = self.dir / filename
        if not path.exists():
            return ""
        return path.read_text(encoding="utf-8")

    def _write(self, filename: str, content: str) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        (self.dir / filename).write_text(content, encoding="utf-8")

    def load(self) -> HarnessSurfaceSnapshot:
        return HarnessSurfaceSnapshot(
            instructions=self._read("instructions.md"),
            guardrails=self._read("guardrails.md"),
            lessons=self._read("lessons.md"),
        )

    def save(
        self,
        *,
        instructions: str | None = None,
        guardrails: str | None = None,
        lessons: str | None = None,
    ) -> HarnessSurfaceSnapshot:
        if instructions is not None:
            self._write("instructions.md", instructions)
        if guardrails is not None:
            self._write("guardrails.md", guardrails)
        if lessons is not None:
            self._write("lessons.md", lessons)
        return self.load()

    def append_lesson(self, lesson: str) -> str:
        clean = lesson.strip()
        if not clean:
            return self._read("lessons.md")
        existing = self._read("lessons.md")
        lines = [line.strip() for line in existing.splitlines() if line.strip()]
        bullet = clean if clean.startswith("- ") else f"- {clean}"
        if bullet not in lines:
            lines.append(bullet)
        updated = "\n".join(lines) + "\n"
        self._write("lessons.md", updated)
        return updated
