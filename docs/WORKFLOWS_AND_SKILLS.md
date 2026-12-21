# Reusable Workflows, Skills, and Trust Boundary

Trussium Agent Harness supports reusable instruction bundles (**skills**) and slash **commands** with deterministic content pinning and an explicit trust boundary.

## Local Skills (`SKILL.md`)

A skill is a directory containing a `SKILL.md` file with optional YAML frontmatter:

```markdown
---
name: release-checklist
description: Verify tests, changelog, and version tags before cutting a release
---

# Release Checklist

1. Run the full test suite.
2. Verify version numbers match.
```

If `name` is omitted from frontmatter, the parent directory name is used. If `description` is omitted, the first non-heading line of the body is used.

### Discovery Locations & Precedence

`discover_skills()` searches in order (first match per skill name wins, so workspace-local skills override user or external skills):

1. **Workspace / project-local** (`source: "workspace"`, `workspace_local: true`):
   - `<project_root>/.trussium/skills/<skill-name>/SKILL.md`
   - `<project_root>/.agents/skills/<skill-name>/SKILL.md`
   - `<project_root>/.claude/skills/<skill-name>/SKILL.md`
2. **User-global** (`source: "user"`, `workspace_local: false`):
   - `~/.trussium/skills/<skill-name>/SKILL.md`
   - `~/.agents/skills/<skill-name>/SKILL.md`
3. **External roots** (`source: "external"`, `workspace_local: false`):
   - Any additional root passed via `extra_roots` outside `<project_root>`.

## Built-in & Custom Commands

`GET /api/commands` (and `GET /api/capabilities`) returns both built-in commands and custom markdown commands:

- **Built-in commands** (`source: "builtin"`): `help`, `status`, `model`, `settings`, `set`, `exit`.
- **Custom commands**: Markdown files under `<project_root>/.trussium/commands/*.md`, `<project_root>/.agents/commands/*.md`, or `~/.trussium/commands/*.md`. Optional `name` and `description` frontmatter fields are supported; otherwise the filename stem is used as the command name.

## Source Pinning (`sha256`)

Every discovered `SKILL.md` is hashed with SHA-256 (`sha256` hex digest of the file's raw bytes) and tagged with its `source` (`workspace`, `user`, or `external`), `source_path`, and `workspace_local` boolean.

## Explicit Trust Model

Discovered skills start **untrusted** (`trusted: false`, `trust_status: "untrusted"`). Trust decisions are persisted in the SQLite `skill_trust` table (`name`, `sha256`, `trusted`, `trusted_at`) in `HarnessStore`.

- **`GET /api/skills?project_id=...`** — Lists discovered skills with their `sha256`, `source`, `workspace_local`, and evaluated trust fields (`trusted`, `hash_mismatch`, `trust_status`, `trusted_sha256`, `trusted_at`).
- **`POST /api/skills/{name}/trust`** — Pins the skill's current `sha256` in `skill_trust` and marks it trusted (`trust_status: "trusted"`). Optionally accepts `project_id` and `sha256` (returns `409 Conflict` if the provided `sha256` does not match the file on disk).
- **`DELETE /api/skills/{name}/trust`** — Revokes trust for `{name}` by deleting its record from `skill_trust`.

### Automatic Untrusting on Content Change (`hash_mismatch`)

If a trusted `SKILL.md` is modified on disk, its newly computed `sha256` no longer matches the pinned `sha256` stored in `skill_trust`. The harness automatically treats the skill as untrusted again:

- `trusted`: `false`
- `hash_mismatch`: `true`
- `trust_status`: `"hash_mismatch"`
- `trusted_sha256`: the previously pinned digest

To re-trust the updated skill, explicitly call `POST /api/skills/{name}/trust` again to pin the new `sha256`.
