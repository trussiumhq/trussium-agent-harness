"""Read-only Git and GitHub data for the Harness review pane."""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path
from threading import Timer
from typing import Any
from urllib.parse import urlsplit

PATCH_LIMIT = 180_000
FILE_LIMIT = 1000

GIT_DIFF = (
    "diff", "--no-ext-diff", "--no-textconv", "--no-color",
    "--ignore-submodules=all", "--find-renames", "--relative",
)
LOCAL_SCOPES = {"staged": ("--cached",), "working": (), "untracked": ()}


class ReviewError(Exception):
    """A review error safe to show in the UI."""


def github_slug(remote: str) -> str | None:
    """Accept GitHub clone URLs while keeping credentials out of responses."""
    if remote.startswith("git@github.com:"):
        path = remote.removeprefix("git@github.com:")
    else:
        try:
            url = urlsplit(remote)
            if url.scheme not in {"https", "http", "ssh"} or url.hostname != "github.com":
                return None
            path = url.path.strip("/")
        except ValueError:
            return None
    slug = path.removesuffix(".git")
    if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", slug):
        return None
    return slug if slug.split("/")[1] not in {".", ".."} else None


def _git(
    root: Path, *args: str, limit: int = PATCH_LIMIT, exit_codes: tuple[int, ...] = (0,),
) -> tuple[bytes, bool, int]:
    # Keep reads scoped to this checkout and avoid optional index writes.
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env["GIT_OPTIONAL_LOCKS"] = "0"
    try:
        with subprocess.Popen(
            ["git", "--literal-pathspecs", "-c", "core.fsmonitor=false", *args],
            cwd=root, env=env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ) as proc:
            assert proc.stdout is not None
            timer = Timer(8, proc.kill)
            timer.daemon = True
            timer.start()
            try:
                output = proc.stdout.read(limit + 1)
                capped = len(output) > limit
                if capped:
                    proc.kill()
                code = proc.wait()
            finally:
                timer.cancel()
    except OSError as exc:
        raise ReviewError("Git or the linked project folder is unavailable.") from exc
    if not capped and code < 0:
        raise ReviewError("Git did not finish in time. Refresh to try again.")
    if not capped and code not in exit_codes:
        raise ReviewError("Git could not read the working tree.")
    return output[:limit], capped, code


def _changed_files(root: Path, scope: str) -> tuple[list[dict[str, Any]], bool]:
    if scope == "untracked":
        raw, capped, _ = _git(root, "ls-files", "--others", "--exclude-standard", "-z", "--")
        return [{"path": path, "status": "?", "scope": scope}
                for path in _paths(raw) if "\ufffd" not in path], capped

    raw, capped, _ = _git(root, *GIT_DIFF, *LOCAL_SCOPES[scope], "--name-status", "-z", "--")
    entries = iter(_paths(raw))
    files = []
    for status in entries:
        first = next(entries, None)
        second = next(entries, None) if status.startswith(("R", "C")) else None
        if first is None or (status.startswith(("R", "C")) and second is None):
            break
        if "\ufffd" in first or (second is not None and "\ufffd" in second):
            continue
        files.append({"path": second or first, "previous_path": first if second else None,
                      "status": status[:1], "scope": scope})
    return files, capped


def _paths(raw: bytes) -> list[str]:
    # Ignore any partial last record when output was capped.
    return raw.decode("utf-8", errors="replace").split("\0")[:-1]


def local_repository(root: Path) -> str | None:
    remote, _, _ = _git(root, "config", "--local", "--get", "remote.origin.url", exit_codes=(0, 1, 128))
    return github_slug(remote.decode(errors="replace").strip())


def local_changes(root: Path) -> dict[str, Any]:
    inside, _, _ = _git(root, "rev-parse", "--is-inside-work-tree", exit_codes=(0, 128))
    if inside.strip() != b"true":
        raise ReviewError("The linked project folder is outside a Git working tree.")
    branch, _, _ = _git(root, "symbolic-ref", "--quiet", "--short", "HEAD", exit_codes=(0, 1))
    files: list[dict[str, Any]] = []
    capped = False
    for scope in LOCAL_SCOPES:
        entries, scope_capped = _changed_files(root, scope)
        files.extend(entries[:FILE_LIMIT])
        capped |= scope_capped or len(entries) > FILE_LIMIT
    return {
        "branch": branch.decode(errors="replace").strip() or "Detached HEAD",
        "repository": local_repository(root),
        "files": files,
        "limited": capped,
    }


def local_patch(root: Path, scope: str, path: str) -> dict[str, Any]:
    if scope not in LOCAL_SCOPES:
        raise ReviewError("Select a valid change group.")
    files, _ = _changed_files(root, scope)
    file = next((file for file in files[:FILE_LIMIT] if file["path"] == path), None)
    if file is None:
        raise ReviewError("This file is no longer in the change list. Refresh to update it.")
    if scope == "untracked":
        # The path is repository reported. Check for changes since enumeration
        # and avoid diffing devices, pipes or directories.
        candidate = root / path
        if candidate.parent.resolve().is_relative_to(root.resolve()) and (
            candidate.is_symlink() or candidate.is_file()
        ):
            raw, capped, _ = _git(
                root, *GIT_DIFF, "--no-index", "--", "/dev/null", path, exit_codes=(0, 1),
            )
        else:
            raise ReviewError("This untracked file is unavailable.")
    else:
        paths = [file["previous_path"], path] if file.get("previous_path") else [path]
        raw, capped, _ = _git(root, *GIT_DIFF, *LOCAL_SCOPES[scope], "--", *paths)
    return {"patch": raw.decode("utf-8", errors="replace"), "limited": capped}


def github_file(item: dict[str, Any]) -> dict[str, Any]:
    patch = item.get("patch") or ""
    return {
        "path": item["filename"],
        "previous_path": item.get("previous_filename"),
        "status": item.get("status"),
        "additions": item.get("additions", 0),
        "deletions": item.get("deletions", 0),
        "patch": patch[:PATCH_LIMIT],
        "limited": len(patch) > PATCH_LIMIT,
    }
