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


class ProjectFolder(BaseModel):
    id: str
    project_id: str
    path: str
    label: str
    is_primary: bool = False
    created_at: str


class ProjectFolderCreate(BaseModel):
    path: str = Field(min_length=1, max_length=1024)
    label: str | None = None


class ProjectRecord(BaseModel):
    id: str
    name: str
    folder_path: str
    folders: list[str] = Field(default_factory=list)
    target: RuntimeTarget = "local"
    coding_model: str | None = None
    vision_model: str | None = None
    created_at: str


class ProjectCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    folder_path: str = Field(min_length=1, max_length=1024)
    folders: list[str] = Field(default_factory=list)
    target: RuntimeTarget = "local"
    coding_model: str | None = None
    vision_model: str | None = None


class HarnessSettings(BaseModel):
    trussium_url: str = DEFAULT_LOCAL_TRUSSIUM_URL
    mcp_sandbox_url: str = DEFAULT_LOCAL_SANDBOX_URL
    mcp_sandbox_token: str = ""
    coding_model: str = "gemini-3.5-flash-lite"
    vision_model: str = "gemini-3.5-flash-lite"
    fallback_model: str = ""
    gemini_api_key: str = ""
    openai_api_key: str = ""
    anthropic_api_key: str = ""
    cf_account_id: str = ""
    cf_api_token: str = ""
    desktop_backend: DesktopBackend = "auto"
    screenshot_max_dim: int = Field(default=1024, ge=64, le=8192)
    approval_mode: ApprovalMode = "prompt"


SECRET_SETTING_FIELDS = (
    "mcp_sandbox_token",
    "gemini_api_key",
    "openai_api_key",
    "anthropic_api_key",
    "cf_api_token",
)


class HarnessSettingsUpdate(BaseModel):
    """Partial settings update; secret fields are write-only."""

    trussium_url: str | None = None
    mcp_sandbox_url: str | None = None
    mcp_sandbox_token: str | None = None
    coding_model: str | None = None
    vision_model: str | None = None
    fallback_model: str | None = None
    gemini_api_key: str | None = None
    openai_api_key: str | None = None
    anthropic_api_key: str | None = None
    cf_account_id: str | None = None
    cf_api_token: str | None = None
    desktop_backend: DesktopBackend | None = None
    screenshot_max_dim: int | None = Field(default=None, ge=64, le=8192)
    approval_mode: ApprovalMode | None = None
    clear_secret_fields: list[
        Literal[
            "mcp_sandbox_token",
            "gemini_api_key",
            "openai_api_key",
            "anthropic_api_key",
            "cf_api_token",
        ]
    ] = Field(default_factory=list)


class HarnessSettingsResponse(BaseModel):
    """Settings suitable for UI/API reads; no secret material is returned."""

    trussium_url: str
    mcp_sandbox_url: str
    coding_model: str
    vision_model: str
    fallback_model: str
    cf_account_id: str
    desktop_backend: DesktopBackend
    screenshot_max_dim: int
    approval_mode: ApprovalMode
    mcp_sandbox_token_configured: bool
    gemini_api_key_configured: bool
    openai_api_key_configured: bool
    anthropic_api_key_configured: bool
    cf_api_token_configured: bool


class FleetPairRequest(BaseModel):
    """One-time Sandbox pairing request for a selected discovered node."""

    node_id: str = Field(min_length=1, max_length=128)
    hostname: str = Field(min_length=1, max_length=255)
    mcp_url: str = Field(min_length=1, max_length=2048)
    code: str = Field(min_length=16, max_length=32)
    tags: list[str] = Field(default_factory=list, max_length=32)


class RunRecord(BaseModel):
    id: str
    project_id: str | None = None
    session_id: str | None = None
    node_id: str | None = None
    goal: str
    status: str
    steps: int = 0
    final_answer: str = ""
    created_at: str


class RunFileCheckpointInfo(BaseModel):
    run_id: str
    path: str
    existed_before: bool
    sha256_before: str | None = None
    sha256_after: str | None = None
    undone_at: str | None = None
    created_at: str
    updated_at: str


class RunFileCheckpoint(RunFileCheckpointInfo):
    original_content: str | None = None
    workspace_root: str | None = None


class SessionRecord(BaseModel):
    id: str
    project_id: str | None = None
    title: str
    created_at: str
    updated_at: str
    archived: bool = False


class SessionCreate(BaseModel):
    project_id: str | None = None
    title: str = Field(default="New Session", min_length=1, max_length=160)


class SessionUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=160)
    archived: bool | None = None
    project_id: str | None = None


class SessionMessage(BaseModel):
    id: int
    session_id: str
    run_id: str | None = None
    role: str
    content: str
    created_at: str


class SkillTrustRecord(BaseModel):
    name: str
    sha256: str
    trusted: bool
    trusted_at: str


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
                    gemini_api_key TEXT NOT NULL DEFAULT '',
                    openai_api_key TEXT NOT NULL DEFAULT '',
                    anthropic_api_key TEXT NOT NULL DEFAULT '',
                    desktop_backend TEXT NOT NULL,
                    screenshot_max_dim INTEGER NOT NULL,
                    approval_mode TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS runs (
                    id TEXT PRIMARY KEY,
                    project_id TEXT,
                    session_id TEXT,
                    node_id TEXT,
                    goal TEXT NOT NULL,
                    status TEXT NOT NULL,
                    steps INTEGER NOT NULL DEFAULT 0,
                    final_answer TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    project_id TEXT,
                    title TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    archived INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS session_messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT NOT NULL,
                    run_id TEXT,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS project_memory (
                    project_id TEXT PRIMARY KEY,
                    content TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS project_folders (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    path TEXT NOT NULL,
                    label TEXT NOT NULL,
                    is_primary INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS run_file_checkpoints (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    run_id TEXT NOT NULL,
                    path TEXT NOT NULL,
                    existed_before INTEGER NOT NULL,
                    original_content TEXT,
                    sha256_before TEXT,
                    sha256_after TEXT,
                    workspace_root TEXT,
                    undone_at TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE(run_id, path)
                );
                CREATE TABLE IF NOT EXISTS skill_trust (
                    name TEXT PRIMARY KEY,
                    sha256 TEXT NOT NULL,
                    trusted INTEGER NOT NULL DEFAULT 1,
                    trusted_at TEXT NOT NULL
                );
                """
            )
            cols = {row[1] for row in self._conn.execute("PRAGMA table_info(settings)").fetchall()}
            session_cols = {row[1] for row in self._conn.execute("PRAGMA table_info(sessions)").fetchall()}
            if "archived" not in session_cols:
                self._conn.execute("ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0")
            if "fallback_model" not in cols:
                self._conn.execute(
                    "ALTER TABLE settings ADD COLUMN fallback_model TEXT NOT NULL DEFAULT ''"
                )
            for col in ("gemini_api_key", "openai_api_key", "anthropic_api_key", "cf_account_id", "cf_api_token"):
                if col not in cols:
                    self._conn.execute(
                        f"ALTER TABLE settings ADD COLUMN {col} TEXT NOT NULL DEFAULT ''"
                    )
            run_cols = {row[1] for row in self._conn.execute("PRAGMA table_info(runs)").fetchall()}
            if "session_id" not in run_cols:
                self._conn.execute("ALTER TABLE runs ADD COLUMN session_id TEXT")
            if "node_id" not in run_cols:
                self._conn.execute("ALTER TABLE runs ADD COLUMN node_id TEXT")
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
            else:
                # Migrate the old self-hosted default introduced by the
                # provider-catalog regression, without overwriting an explicit
                # model choice made by the user.
                self._conn.execute(
                    """
                    UPDATE settings
                    SET coding_model = ?, vision_model = ?
                    WHERE id = 1 AND coding_model = 'gpt-4.1-mini'
                      AND vision_model = 'gpt-4.1-mini'
                    """,
                    (HarnessSettings.model_fields["coding_model"].default,
                     HarnessSettings.model_fields["vision_model"].default),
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
        all_folders = [payload.folder_path.strip()]
        for extra in payload.folders:
            cleaned = extra.strip()
            if cleaned and cleaned not in all_folders:
                all_folders.append(cleaned)
        record = ProjectRecord(
            id=f"proj-{uuid.uuid4().hex[:8]}",
            name=payload.name.strip(),
            folder_path=payload.folder_path.strip(),
            folders=all_folders,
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
                "vision_model, fallback_model, gemini_api_key, openai_api_key, anthropic_api_key, "
                "cf_account_id, cf_api_token, desktop_backend, screenshot_max_dim, approval_mode "
                "FROM settings WHERE id = 1"
            ).fetchone()
        return HarnessSettings.model_validate(dict(row))

    def update_settings(self, settings: HarnessSettings) -> HarnessSettings:
        with self._lock:
            self._conn.execute(
                """
                UPDATE settings
                SET trussium_url = ?, mcp_sandbox_url = ?, mcp_sandbox_token = ?,
                    coding_model = ?, vision_model = ?, fallback_model = ?,
                    gemini_api_key = ?, openai_api_key = ?, anthropic_api_key = ?,
                    cf_account_id = ?, cf_api_token = ?,
                    desktop_backend = ?, screenshot_max_dim = ?, approval_mode = ?
                WHERE id = 1
                """,
                (
                    settings.trussium_url,
                    settings.mcp_sandbox_url,
                    settings.mcp_sandbox_token,
                    settings.coding_model,
                    settings.vision_model,
                    settings.fallback_model,
                    settings.gemini_api_key,
                    settings.openai_api_key,
                    settings.anthropic_api_key,
                    settings.cf_account_id,
                    settings.cf_api_token,
                    settings.desktop_backend,
                    settings.screenshot_max_dim,
                    settings.approval_mode,
                ),
            )
            self._conn.commit()
        return self.get_settings()

    def create_run(
        self,
        *,
        project_id: str | None,
        goal: str,
        session_id: str | None = None,
        node_id: str | None = None,
    ) -> RunRecord:
        record = RunRecord(
            id=f"run-{uuid.uuid4().hex[:8]}",
            project_id=project_id,
            session_id=session_id,
            node_id=node_id,
            goal=goal,
            status="running",
            created_at=datetime.now(UTC).isoformat(),
        )
        with self._lock:
            self._conn.execute(
                "INSERT INTO runs (id, project_id, session_id, node_id, goal, status, steps, final_answer, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    record.id,
                    record.project_id,
                    record.session_id,
                    record.node_id,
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
                "SELECT id, project_id, session_id, node_id, goal, status, steps, final_answer, created_at "
                "FROM runs ORDER BY created_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [RunRecord.model_validate(dict(r)) for r in rows]

    def get_run(self, run_id: str) -> RunRecord | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT id, project_id, session_id, node_id, goal, status, steps, final_answer, created_at "
                "FROM runs WHERE id = ?",
                (run_id,),
            ).fetchone()
        return RunRecord.model_validate(dict(row)) if row is not None else None

    def record_file_checkpoint(
        self,
        run_id: str,
        path: str,
        *,
        existed_before: bool,
        original_content: str | None,
        sha256_before: str | None,
        sha256_after: str | None,
        workspace_root: str | None = None,
    ) -> RunFileCheckpoint:
        now = datetime.now(UTC).isoformat()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO run_file_checkpoints (
                    run_id, path, existed_before, original_content,
                    sha256_before, sha256_after, workspace_root,
                    undone_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
                ON CONFLICT(run_id, path) DO UPDATE SET
                    sha256_after = excluded.sha256_after,
                    workspace_root = COALESCE(run_file_checkpoints.workspace_root, excluded.workspace_root),
                    undone_at = NULL,
                    updated_at = excluded.updated_at
                """,
                (
                    run_id,
                    path,
                    1 if existed_before else 0,
                    original_content,
                    sha256_before,
                    sha256_after,
                    workspace_root,
                    now,
                    now,
                ),
            )
            self._conn.commit()
            row = self._conn.execute(
                "SELECT run_id, path, existed_before, original_content, sha256_before, "
                "sha256_after, workspace_root, undone_at, created_at, updated_at "
                "FROM run_file_checkpoints WHERE run_id = ? AND path = ?",
                (run_id, path),
            ).fetchone()
        assert row is not None
        data = dict(row)
        data["existed_before"] = bool(data["existed_before"])
        return RunFileCheckpoint.model_validate(data)

    def list_run_checkpoints(self, run_id: str) -> list[RunFileCheckpoint]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT run_id, path, existed_before, original_content, sha256_before, "
                "sha256_after, workspace_root, undone_at, created_at, updated_at "
                "FROM run_file_checkpoints WHERE run_id = ? ORDER BY id ASC",
                (run_id,),
            ).fetchall()
        result: list[RunFileCheckpoint] = []
        for row in rows:
            data = dict(row)
            data["existed_before"] = bool(data["existed_before"])
            result.append(RunFileCheckpoint.model_validate(data))
        return result

    def mark_run_checkpoints_undone(self, run_id: str) -> None:
        now = datetime.now(UTC).isoformat()
        with self._lock:
            self._conn.execute(
                "UPDATE run_file_checkpoints SET undone_at = ?, updated_at = ? "
                "WHERE run_id = ? AND undone_at IS NULL",
                (now, now, run_id),
            )
            self._conn.commit()

    def create_session(
        self,
        *,
        project_id: str | None = None,
        title: str = "New Session",
    ) -> SessionRecord:
        now = datetime.now(UTC).isoformat()
        record = SessionRecord(
            id=f"sess-{uuid.uuid4().hex[:8]}",
            project_id=project_id,
            title=title.strip() or "New Session",
            created_at=now,
            updated_at=now,
        )
        with self._lock:
            self._conn.execute(
                "INSERT INTO sessions (id, project_id, title, created_at, updated_at, archived) "
                "VALUES (?, ?, ?, ?, ?, 0)",
                (record.id, record.project_id, record.title, record.created_at, record.updated_at),
            )
            self._conn.commit()
        return record

    def list_sessions(self, limit: int = 25) -> list[SessionRecord]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, project_id, title, created_at, updated_at, archived "
                "FROM sessions ORDER BY updated_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [SessionRecord.model_validate(dict(r)) for r in rows]

    def get_session(self, session_id: str) -> SessionRecord | None:
        with self._lock:
            row = self._conn.execute(
            "SELECT id, project_id, title, created_at, updated_at, archived FROM sessions WHERE id = ?",
                (session_id,),
            ).fetchone()
        return SessionRecord.model_validate(dict(row)) if row else None

    def delete_session(self, session_id: str) -> bool:
        with self._lock:
            self._conn.execute("DELETE FROM session_messages WHERE session_id = ?", (session_id,))
            cur = self._conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
            self._conn.commit()
            return cur.rowcount > 0

    def rename_session(self, session_id: str, title: str) -> SessionRecord | None:
        cleaned = title.strip()
        if not cleaned:
            return None
        now = datetime.now(UTC).isoformat()
        with self._lock:
            cur = self._conn.execute(
                "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?",
                (cleaned, now, session_id),
            )
            self._conn.commit()
            if cur.rowcount == 0:
                return None
        return self.get_session(session_id)

    def set_session_project(self, session_id: str, project_id: str | None) -> SessionRecord | None:
        now = datetime.now(UTC).isoformat()
        with self._lock:
            cur = self._conn.execute(
                "UPDATE sessions SET project_id = ?, updated_at = ? WHERE id = ?",
                (project_id, now, session_id),
            )
            self._conn.commit()
            if cur.rowcount == 0:
                return None
        return self.get_session(session_id)

    def set_session_archived(self, session_id: str, archived: bool) -> SessionRecord | None:
        now = datetime.now(UTC).isoformat()
        with self._lock:
            cur = self._conn.execute(
                "UPDATE sessions SET archived = ?, updated_at = ? WHERE id = ?",
                (1 if archived else 0, now, session_id),
            )
            self._conn.commit()
            if cur.rowcount == 0:
                return None
        return self.get_session(session_id)

    def append_session_message(
        self,
        session_id: str,
        *,
        role: str,
        content: str,
        run_id: str | None = None,
    ) -> SessionMessage:
        now = datetime.now(UTC).isoformat()
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO session_messages (session_id, run_id, role, content, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (session_id, run_id, role, content, now),
            )
            self._conn.execute(
                "UPDATE sessions SET updated_at = ? WHERE id = ?",
                (now, session_id),
            )
            self._conn.commit()
            msg_id = int(cur.lastrowid or 0)
        return SessionMessage(
            id=msg_id,
            session_id=session_id,
            run_id=run_id,
            role=role,
            content=content,
            created_at=now,
        )

    def list_project_folders(self, project_id: str) -> list[ProjectFolder]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, project_id, path, label, is_primary, created_at "
                "FROM project_folders WHERE project_id = ? ORDER BY is_primary DESC, created_at ASC",
                (project_id,),
            ).fetchall()
        return [
            ProjectFolder(
                id=str(r["id"]),
                project_id=str(r["project_id"]),
                path=str(r["path"]),
                label=str(r["label"]),
                is_primary=bool(r["is_primary"]),
                created_at=str(r["created_at"]),
            )
            for r in rows
        ]

    def add_project_folder(
        self, project_id: str, path: str, label: str | None = None, *, is_primary: bool = False
    ) -> ProjectFolder:
        folder_id = f"fld-{uuid.uuid4().hex[:8]}"
        now = datetime.now(UTC).isoformat()
        clean_path = path.strip()
        clean_label = (label or Path(clean_path).name or clean_path).strip()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO project_folders (id, project_id, path, label, is_primary, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (folder_id, project_id, clean_path, clean_label, 1 if is_primary else 0, now),
            )
            self._conn.commit()
        return ProjectFolder(
            id=folder_id,
            project_id=project_id,
            path=clean_path,
            label=clean_label,
            is_primary=is_primary,
            created_at=now,
        )

    def remove_project_folder(self, project_id: str, folder_id: str) -> bool:
        with self._lock:
            cur = self._conn.execute(
                "DELETE FROM project_folders WHERE project_id = ? AND id = ?",
                (project_id, folder_id),
            )
            self._conn.commit()
        return cur.rowcount > 0

    def get_project_memory(self, project_id: str) -> str:
        with self._lock:
            row = self._conn.execute(
                "SELECT content FROM project_memory WHERE project_id = ?",
                (project_id,),
            ).fetchone()
        return str(row["content"]) if row is not None else ""

    def set_project_memory(self, project_id: str, content: str) -> str:
        now = datetime.now(UTC).isoformat()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO project_memory (project_id, content, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(project_id) DO UPDATE SET
                    content = excluded.content,
                    updated_at = excluded.updated_at
                """,
                (project_id, content, now),
            )
            self._conn.commit()
        return content

    def fork_session(self, session_id: str, title: str | None = None) -> SessionRecord | None:
        src = self.get_session(session_id)
        if src is None:
            return None
        messages = self.list_session_messages(session_id, limit=6)
        new_title = (title or f"{src.title} (fork)").strip()
        forked = self.create_session(title=new_title, project_id=src.project_id)
        if messages:
            summary_lines = [f"- {m.role}: {m.content[:300]}" for m in messages]
            self.append_session_message(
                forked.id,
                role="assistant",
                content="[Continued from previous session]\n" + "\n".join(summary_lines),
            )
        return forked

    def list_session_messages(self, session_id: str, limit: int = 200) -> list[SessionMessage]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, session_id, run_id, role, content, created_at "
                "FROM session_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?",
                (session_id, limit),
            ).fetchall()
        return [SessionMessage.model_validate(dict(r)) for r in reversed(rows)]

    def get_skill_trust(self, name: str) -> SkillTrustRecord | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT name, sha256, trusted, trusted_at FROM skill_trust WHERE name = ?",
                (name,),
            ).fetchone()
        if row is None:
            return None
        data = dict(row)
        data["trusted"] = bool(data["trusted"])
        return SkillTrustRecord.model_validate(data)

    def list_skill_trusts(self) -> list[SkillTrustRecord]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT name, sha256, trusted, trusted_at FROM skill_trust ORDER BY name ASC"
            ).fetchall()
        records: list[SkillTrustRecord] = []
        for row in rows:
            data = dict(row)
            data["trusted"] = bool(data["trusted"])
            records.append(SkillTrustRecord.model_validate(data))
        return records

    def set_skill_trust(
        self,
        name: str,
        sha256: str,
        *,
        trusted: bool = True,
    ) -> SkillTrustRecord:
        now = datetime.now(UTC).isoformat()
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO skill_trust (name, sha256, trusted, trusted_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET
                    sha256 = excluded.sha256,
                    trusted = excluded.trusted,
                    trusted_at = excluded.trusted_at
                """,
                (name, sha256, 1 if trusted else 0, now),
            )
            self._conn.commit()
        return SkillTrustRecord(name=name, sha256=sha256, trusted=trusted, trusted_at=now)

    def delete_skill_trust(self, name: str) -> bool:
        with self._lock:
            cur = self._conn.execute("DELETE FROM skill_trust WHERE name = ?", (name,))
            self._conn.commit()
        return cur.rowcount > 0
