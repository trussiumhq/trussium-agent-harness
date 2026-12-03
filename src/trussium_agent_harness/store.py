"""SQLite persistence for Trussium Agent Harness projects, settings, and runs."""

from __future__ import annotations

import os
import sqlite3
import threading
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

from trussium_agent_harness.config import (
    DEFAULT_LOCAL_SANDBOX_URL,
    DEFAULT_LOCAL_TRUSSIUM_URL,
    ApprovalMode,
    RuntimeTarget,
)

DesktopBackend = Literal["auto", "macos", "linux-x11", "linux-wayland", "linux-xvfb", "windows"]


class ProjectRecord(BaseModel):
    id: str
    name: str
    folder_path: str
    target: RuntimeTarget = "local"
    coding_model: str | None = None
    vision_model: str | None = None
    created_at: str


class ProjectCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    folder_path: str = Field(min_length=1, max_length=1024)
    target: RuntimeTarget = "local"
    coding_model: str | None = None
    vision_model: str | None = None


class HarnessSettings(BaseModel):
    trussium_url: str = DEFAULT_LOCAL_TRUSSIUM_URL
    mcp_sandbox_url: str = DEFAULT_LOCAL_SANDBOX_URL
    mcp_sandbox_token: str = ""
    coding_model: str = "gpt-4.1-mini"
    vision_model: str = "gpt-4.1-mini"
    fallback_model: str = ""
    desktop_backend: DesktopBackend = "auto"
    screenshot_max_dim: int = Field(default=1024, ge=64, le=8192)
    approval_mode: ApprovalMode = "prompt"


class RunRecord(BaseModel):
    id: str
    project_id: str | None = None
    goal: str
    status: str
    steps: int = 0
    final_answer: str = ""
    created_at: str


def default_db_path() -> Path:
    env_path = os.environ.get("TRUSSIUM_HARNESS_DB")
    if env_path:
        return Path(env_path)
    return Path.home() / ".trussium" / "harness.db"


class HarnessStore:
    """Thread-safe SQLite store for projects, settings, and run history."""

    def __init__(self, db_path: Path | None = None) -> None:
        self._path = db_path or default_db_path()
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(str(self._path), check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._init_schema()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def _init_schema(self) -> None:
        with self._lock:
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS projects (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    folder_path TEXT NOT NULL,
                    target TEXT NOT NULL,
                    coding_model TEXT,
                    vision_model TEXT,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS settings (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    trussium_url TEXT NOT NULL,
                    mcp_sandbox_url TEXT NOT NULL,
                    mcp_sandbox_token TEXT NOT NULL,
                    coding_model TEXT NOT NULL,
                    vision_model TEXT NOT NULL,
                    fallback_model TEXT NOT NULL DEFAULT '',
                    desktop_backend TEXT NOT NULL,
                    screenshot_max_dim INTEGER NOT NULL,
                    approval_mode TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS runs (
                    id TEXT PRIMARY KEY,
                    project_id TEXT,
                    goal TEXT NOT NULL,
                    status TEXT NOT NULL,
                    steps INTEGER NOT NULL DEFAULT 0,
                    final_answer TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                );
                """
            )
            cols = {
                row[1]
                for row in self._conn.execute("PRAGMA table_info(settings)").fetchall()
            }
            if "fallback_model" not in cols:
                self._conn.execute(
                    "ALTER TABLE settings ADD COLUMN fallback_model TEXT NOT NULL DEFAULT ''"
                )
            cur = self._conn.execute("SELECT COUNT(*) FROM settings WHERE id = 1")
            if int(cur.fetchone()[0]) == 0:
                defaults = HarnessSettings()
                self._conn.execute(
                    """
                    INSERT INTO settings (
                        id, trussium_url, mcp_sandbox_url, mcp_sandbox_token,
                        coding_model, vision_model, fallback_model, desktop_backend,
                        screenshot_max_dim, approval_mode
                    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        defaults.trussium_url,
                        defaults.mcp_sandbox_url,
                        defaults.mcp_sandbox_token,
                        defaults.coding_model,
                        defaults.vision_model,
                        defaults.fallback_model,
                        defaults.desktop_backend,
                        defaults.screenshot_max_dim,
                        defaults.approval_mode,
                    ),
                )
            self._conn.commit()

    def list_projects(self) -> list[ProjectRecord]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, name, folder_path, target, coding_model, vision_model, created_at "
                "FROM projects ORDER BY created_at DESC"
            ).fetchall()
        return [ProjectRecord.model_validate(dict(r)) for r in rows]

    def get_project(self, project_id: str) -> ProjectRecord | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT id, name, folder_path, target, coding_model, vision_model, created_at "
                "FROM projects WHERE id = ?",
                (project_id,),
            ).fetchone()
        return ProjectRecord.model_validate(dict(row)) if row else None

    def create_project(self, payload: ProjectCreate) -> ProjectRecord:
        record = ProjectRecord(
            id=f"proj-{uuid.uuid4().hex[:8]}",
            name=payload.name.strip(),
            folder_path=payload.folder_path.strip(),
            target=payload.target,
            coding_model=payload.coding_model,
            vision_model=payload.vision_model,
            created_at=datetime.now(UTC).isoformat(),
        )
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO projects (id, name, folder_path, target, coding_model, vision_model, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    record.id,
                    record.name,
                    record.folder_path,
                    record.target,
                    record.coding_model,
                    record.vision_model,
                    record.created_at,
                ),
            )
            self._conn.commit()
        return record

    def delete_project(self, project_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM projects WHERE id = ?", (project_id,))
            self._conn.commit()
            return cur.rowcount > 0

    def get_settings(self) -> HarnessSettings:
        with self._lock:
            row = self._conn.execute(
                "SELECT trussium_url, mcp_sandbox_url, mcp_sandbox_token, coding_model, "
                "vision_model, fallback_model, desktop_backend, screenshot_max_dim, approval_mode "
                "FROM settings WHERE id = 1"
            ).fetchone()
        return HarnessSettings.model_validate(dict(row))

    def update_settings(self, settings: HarnessSettings) -> HarnessSettings:
        with self._lock:
            self._conn.execute(
                """
                UPDATE settings
                SET trussium_url = ?, mcp_sandbox_url = ?, mcp_sandbox_token = ?,
                    coding_model = ?, vision_model = ?, fallback_model = ?, desktop_backend = ?,
                    screenshot_max_dim = ?, approval_mode = ?
                WHERE id = 1
                """,
                (
                    settings.trussium_url,
                    settings.mcp_sandbox_url,
                    settings.mcp_sandbox_token,
                    settings.coding_model,
                    settings.vision_model,
                    settings.fallback_model,
                    settings.desktop_backend,
                    settings.screenshot_max_dim,
                    settings.approval_mode,
                ),
            )
            self._conn.commit()
        return self.get_settings()

    def create_run(self, *, project_id: str | None, goal: str) -> RunRecord:
        record = RunRecord(
            id=f"run-{uuid.uuid4().hex[:8]}",
            project_id=project_id,
            goal=goal,
            status="running",
            created_at=datetime.now(UTC).isoformat(),
        )
        with self._lock:
            self._conn.execute(
                "INSERT INTO runs (id, project_id, goal, status, steps, final_answer, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (
                    record.id,
                    record.project_id,
                    record.goal,
                    record.status,
                    record.steps,
                    record.final_answer,
                    record.created_at,
                ),
            )
            self._conn.commit()
        return record

    def finish_run(self, run_id: str, *, status: str, steps: int, final_answer: str) -> None:
        with self._lock:
            self._conn.execute(
                "UPDATE runs SET status = ?, steps = ?, final_answer = ? WHERE id = ?",
                (status, steps, final_answer, run_id),
            )
            self._conn.commit()

    def list_runs(self, limit: int = 25) -> list[RunRecord]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, project_id, goal, status, steps, final_answer, created_at "
                "FROM runs ORDER BY created_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [RunRecord.model_validate(dict(r)) for r in rows]
