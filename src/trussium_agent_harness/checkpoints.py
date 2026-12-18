"""Run-scoped file checkpoint recording and reversible undo support."""

from __future__ import annotations

import hashlib
import threading
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Mapping

from trussium_agent_harness.store import HarnessStore, RunFileCheckpoint

FILE_MUTATION_TOOLS = frozenset({"write_file", "edit_file"})


class CheckpointConflictError(RuntimeError):
    """Raised when undoing a run would overwrite newer external file edits."""

    def __init__(self, paths: list[str]) -> None:
        self.paths = paths
        super().__init__(f"checkpoint_conflict: {', '.join(paths)}")


@dataclass(frozen=True)
class PreEditSnapshot:
    canonical_path: str
    existed_before: bool
    original_content: str | None
    sha256_before: str | None
    workspace_root: str | None
    already_recorded: bool = False


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_text(text: str) -> str:
    return sha256_bytes(text.encode("utf-8"))


def resolve_workspace_path(workspace_root: str | Path, raw_path: str) -> tuple[Path, str]:
    root = Path(workspace_root).resolve()
    candidate = (root / raw_path).resolve()
    rel = candidate.relative_to(root)
    return candidate, rel.as_posix()


def _normalize_relative_path(raw_path: str) -> str:
    stripped = raw_path.strip()
    while stripped.startswith("./"):
        stripped = stripped[2:]
    return PurePosixPath(stripped or ".").as_posix()


def _tool_result_is_error(tool_result: Mapping[str, Any] | None) -> bool:
    if not isinstance(tool_result, Mapping):
        return True
    if tool_result.get("isError"):
        return True
    structured = tool_result.get("structuredContent")
    if isinstance(structured, Mapping) and structured.get("error"):
        return True
    return False


def _read_via_sandbox(sandbox: Any, path_arg: str) -> tuple[bool, str | None, str | None]:
    chunks: list[str] = []
    start_line = 1
    page_size = 100_000
    while True:
        try:
            result = sandbox.call_tool(
                "read_file",
                {"path": path_arg, "start_line": start_line, "end_line": start_line + page_size - 1},
            )
        except Exception:
            return False, None, None
        if _tool_result_is_error(result):
            return False, None, None
        structured = result.get("structuredContent") if isinstance(result, Mapping) else None
        if not isinstance(structured, Mapping):
            return False, None, None
        content = structured.get("content")
        if not isinstance(content, str):
            return False, None, None
        chunks.append(content)
        total_lines = structured.get("total_lines")
        end_line = structured.get("end_line")
        if (
            isinstance(total_lines, int)
            and isinstance(end_line, int)
            and total_lines > end_line
            and end_line >= start_line
        ):
            start_line = end_line + 1
            continue
        break
    full_content = "\n".join(chunks)
    return True, full_content, sha256_text(full_content)


def _snapshot_file(
    path_arg: str,
    *,
    workspace_root: str | Path | None,
    sandbox: Any | None,
) -> tuple[str, bool, str | None, str | None, str | None]:
    if workspace_root is not None:
        root_path = Path(workspace_root)
        if root_path.is_dir():
            target, rel_path = resolve_workspace_path(root_path, path_arg)
            resolved_root = str(root_path.resolve())
            if target.is_file():
                raw = target.read_bytes()
                return rel_path, True, raw.decode("utf-8"), sha256_bytes(raw), resolved_root
            return rel_path, False, None, None, resolved_root

    candidate = Path(path_arg)
    if candidate.is_absolute():
        resolved = candidate.resolve()
        if resolved.is_file():
            raw = resolved.read_bytes()
            return str(resolved), True, raw.decode("utf-8"), sha256_bytes(raw), None
        return str(resolved), False, None, None, None

    canonical = _normalize_relative_path(path_arg)
    if sandbox is not None:
        existed, text, digest = _read_via_sandbox(sandbox, path_arg)
        return canonical, existed, text, digest, None
    return canonical, False, None, None, None


class FileCheckpointRecorder:
    """Records pre-run file snapshots and post-edit hashes for a single run."""

    def __init__(
        self,
        store: HarnessStore,
        run_id: str,
        workspace_root: str | Path | None = None,
    ) -> None:
        self._store = store
        self._run_id = run_id
        self._workspace_root = str(Path(workspace_root).resolve()) if workspace_root else None
        self._lock = threading.Lock()
        self._recorded_paths: set[str] = set()

    def before_edit(self, path_arg: str, *, sandbox: Any | None = None) -> PreEditSnapshot | None:
        cleaned = path_arg.strip()
        if not cleaned:
            return None
        try:
            canonical, existed, content, digest, root_str = _snapshot_file(
                cleaned,
                workspace_root=self._workspace_root,
                sandbox=sandbox,
            )
        except ValueError:
            return None
        with self._lock:
            already_recorded = canonical in self._recorded_paths
        return PreEditSnapshot(
            canonical_path=canonical,
            existed_before=existed,
            original_content=content,
            sha256_before=digest,
            workspace_root=root_str,
            already_recorded=already_recorded,
        )

    def after_edit(
        self,
        snapshot: PreEditSnapshot | None,
        path_arg: str,
        *,
        sandbox: Any | None = None,
    ) -> None:
        if snapshot is None:
            return
        try:
            _, existed_after, _, sha256_after, root_str = _snapshot_file(
                path_arg.strip(),
                workspace_root=snapshot.workspace_root or self._workspace_root,
                sandbox=sandbox,
            )
        except ValueError:
            return
        if not existed_after or sha256_after is None:
            return
        with self._lock:
            self._store.record_file_checkpoint(
                self._run_id,
                snapshot.canonical_path,
                existed_before=snapshot.existed_before,
                original_content=snapshot.original_content,
                sha256_before=snapshot.sha256_before,
                sha256_after=sha256_after,
                workspace_root=snapshot.workspace_root or root_str,
            )
            self._recorded_paths.add(snapshot.canonical_path)


def _resolve_checkpoint_target(cp: RunFileCheckpoint) -> Path | None:
    if cp.workspace_root:
        root = Path(cp.workspace_root)
        if root.is_dir():
            target, _ = resolve_workspace_path(root, cp.path)
            return target
    candidate = Path(cp.path)
    if candidate.is_absolute():
        return candidate.resolve()
    return None


def _current_file_hash(cp: RunFileCheckpoint, target: Path | None, sandbox_client: Any | None) -> str | None:
    if target is not None:
        if target.is_file():
            return sha256_bytes(target.read_bytes())
        return None
    if sandbox_client is not None:
        existed, _, digest = _read_via_sandbox(sandbox_client, cp.path)
        return digest if existed else None
    return None


def undo_run_checkpoints(
    store: HarnessStore,
    run_id: str,
    *,
    force: bool = False,
    sandbox_client: Any | None = None,
) -> dict[str, Any]:
    """Restore files touched by a run to their pre-run state."""
    checkpoints = store.list_run_checkpoints(run_id)
    pending = [cp for cp in checkpoints if cp.undone_at is None]
    if not pending:
        return {"run_id": run_id, "restored": [], "deleted": [], "forced": force}

    targets: list[tuple[RunFileCheckpoint, Path | None]] = []
    conflicts: list[str] = []
    for cp in pending:
        target = _resolve_checkpoint_target(cp)
        targets.append((cp, target))
        if not force:
            current_hash = _current_file_hash(cp, target, sandbox_client)
            if current_hash != cp.sha256_after:
                conflicts.append(cp.path)

    if conflicts:
        raise CheckpointConflictError(conflicts)

    restored: list[str] = []
    deleted: list[str] = []
    for cp, target in targets:
        if cp.existed_before:
            content = cp.original_content if cp.original_content is not None else ""
            if target is not None:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8")
            elif sandbox_client is not None:
                sandbox_client.call_tool(
                    "write_file",
                    {"path": cp.path, "content": content, "overwrite": True},
                )
            restored.append(cp.path)
        else:
            if target is not None:
                if target.is_file():
                    target.unlink()
            elif sandbox_client is not None:
                sandbox_client.call_tool("delete_file", {"path": cp.path})
            deleted.append(cp.path)

    store.mark_run_checkpoints_undone(run_id)
    return {"run_id": run_id, "restored": restored, "deleted": deleted, "forced": force}
