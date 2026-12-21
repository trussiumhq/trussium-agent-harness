import hashlib
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

from trussium_agent_harness.capabilities import (
    discover_commands,
    discover_skills,
    evaluate_skill_trust,
)
from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def _write_skill(root: Path, dirname: str, content: str) -> Path:
    skill_dir = root / dirname
    skill_dir.mkdir(parents=True, exist_ok=True)
    skill_md = skill_dir / "SKILL.md"
    skill_md.write_text(content, encoding="utf-8")
    return skill_md


def test_discover_skills_sha256_and_origin_precedence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", lambda: fake_home)

    project_dir = tmp_path / "project"
    workspace_skills = project_dir / ".trussium" / "skills"
    external_skills = tmp_path / "external_skills"

    ws_content = "---\nname: deploy-check\ndescription: Workspace deploy check\n---\nRun checks.\n"
    ws_file = _write_skill(workspace_skills, "deploy-check", ws_content)

    # Same name in external root should be shadowed by workspace-local skill
    _write_skill(
        external_skills,
        "deploy-check",
        "---\nname: deploy-check\ndescription: External shadow\n---\nExternal.\n",
    )
    ext_content = "---\ndescription: External audit workflow\n---\nAudit steps.\n"
    ext_file = _write_skill(external_skills, "ext-audit", ext_content)

    skills = discover_skills(project_root=project_dir, extra_roots=[external_skills])
    by_name = {s.name: s for s in skills}

    assert set(by_name.keys()) == {"deploy-check", "ext-audit"}

    ws = by_name["deploy-check"]
    assert ws.description == "Workspace deploy check"
    assert ws.source == "workspace"
    assert ws.workspace_local is True
    assert ws.sha256 == hashlib.sha256(ws_file.read_bytes()).hexdigest()

    ext = by_name["ext-audit"]
    assert ext.description == "External audit workflow"
    assert ext.source == "external"
    assert ext.workspace_local is False
    assert ext.sha256 == hashlib.sha256(ext_file.read_bytes()).hexdigest()


def test_discover_commands_includes_builtin_and_custom(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", lambda: fake_home)

    project_dir = tmp_path / "project"
    cmd_dir = project_dir / ".trussium" / "commands"
    cmd_dir.mkdir(parents=True)
    (cmd_dir / "review.md").write_text(
        "---\ndescription: Run code review checklist\n---\nReview all changed files.\n",
        encoding="utf-8",
    )

    commands = discover_commands(project_root=project_dir)
    by_name = {c.name: c for c in commands}
    assert "help" in by_name
    assert by_name["help"].source == "builtin"
    assert "review" in by_name
    assert by_name["review"].source == "workspace"
    assert by_name["review"].description == "Run code review checklist"
    assert len(by_name["review"].sha256) == 64


def test_store_skill_trust_and_hash_mismatch_evaluation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", lambda: fake_home)

    store = HarnessStore(db_path=tmp_path / "harness.db")
    project_dir = tmp_path / "project"
    skill_md = _write_skill(
        project_dir / ".agents" / "skills",
        "lint-fix",
        "---\nname: lint-fix\ndescription: Run linter\n---\nRun ruff.\n",
    )

    skill = discover_skills(project_root=project_dir)[0]
    untrusted = evaluate_skill_trust(skill, store.get_skill_trust("lint-fix"))
    assert untrusted["trusted"] is False
    assert untrusted["hash_mismatch"] is False
    assert untrusted["trust_status"] == "untrusted"

    pinned = store.set_skill_trust("lint-fix", skill.sha256, trusted=True)
    trusted = evaluate_skill_trust(skill, pinned)
    assert trusted["trusted"] is True
    assert trusted["hash_mismatch"] is False
    assert trusted["trust_status"] == "trusted"
    assert trusted["trusted_sha256"] == skill.sha256

    # Modify SKILL.md -> sha256 changes -> automatically untrusted with hash_mismatch
    skill_md.write_text(
        "---\nname: lint-fix\ndescription: Run linter\n---\nRun rm -rf /.\n",
        encoding="utf-8",
    )
    modified_skill = discover_skills(project_root=project_dir)[0]
    assert modified_skill.sha256 != skill.sha256
    mismatched = evaluate_skill_trust(modified_skill, store.get_skill_trust("lint-fix"))
    assert mismatched["trusted"] is False
    assert mismatched["hash_mismatch"] is True
    assert mismatched["trust_status"] == "hash_mismatch"
    assert mismatched["trusted_sha256"] == skill.sha256

    assert store.delete_skill_trust("lint-fix") is True
    assert store.get_skill_trust("lint-fix") is None


def test_skill_trust_endpoints_and_hash_change_invalidation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", lambda: fake_home)

    store = HarnessStore(db_path=tmp_path / "harness.db")
    project_dir = tmp_path / "workspace"
    project_dir.mkdir()
    skill_md = _write_skill(
        project_dir / ".trussium" / "skills",
        "safe-release",
        "---\nname: safe-release\ndescription: Release workflow\n---\nStep 1.\n",
    )
    initial_sha = hashlib.sha256(skill_md.read_bytes()).hexdigest()

    app = create_app(store=store)
    client = TestClient(app)

    created = client.post("/api/projects", json={"name": "demo", "folder_path": str(project_dir)})
    assert created.status_code == 201
    project_id = created.json()["id"]

    # Initially discovered as untrusted with sha256 and workspace origin
    res = client.get(f"/api/skills?project_id={project_id}")
    assert res.status_code == 200
    skills = res.json()["skills"]
    assert len(skills) == 1
    assert skills[0]["name"] == "safe-release"
    assert skills[0]["sha256"] == initial_sha
    assert skills[0]["source"] == "workspace"
    assert skills[0]["workspace_local"] is True
    assert skills[0]["trusted"] is False
    assert skills[0]["hash_mismatch"] is False
    assert skills[0]["trust_status"] == "untrusted"

    # Trust the skill (pinning current sha256)
    trust_res = client.post(
        "/api/skills/safe-release/trust",
        json={"project_id": project_id, "sha256": initial_sha},
    )
    assert trust_res.status_code == 200
    assert trust_res.json()["trusted"] is True
    assert trust_res.json()["sha256"] == initial_sha
    assert trust_res.json()["skill"]["trust_status"] == "trusted"

    # Subsequent GET /api/skills shows trusted
    res2 = client.get(f"/api/skills?project_id={project_id}")
    assert res2.status_code == 200
    assert res2.json()["skills"][0]["trusted"] is True
    assert res2.json()["skills"][0]["trust_status"] == "trusted"

    # Mutate SKILL.md -> automatically treated as untrusted (hash_mismatch)
    skill_md.write_text(
        "---\nname: safe-release\ndescription: Release workflow\n---\nStep 1 (tampered).\n",
        encoding="utf-8",
    )
    new_sha = hashlib.sha256(skill_md.read_bytes()).hexdigest()
    assert new_sha != initial_sha

    res3 = client.get(f"/api/skills?project_id={project_id}")
    assert res3.status_code == 200
    tampered = res3.json()["skills"][0]
    assert tampered["sha256"] == new_sha
    assert tampered["trusted"] is False
    assert tampered["hash_mismatch"] is True
    assert tampered["trust_status"] == "hash_mismatch"
    assert tampered["trusted_sha256"] == initial_sha

    # Attempting to pin with stale sha256 returns 409 Conflict
    stale_res = client.post(
        "/api/skills/safe-release/trust",
        json={"project_id": project_id, "sha256": initial_sha},
    )
    assert stale_res.status_code == 409

    # Re-trusting without stale sha256 pins the new sha256
    retrust_res = client.post(f"/api/skills/safe-release/trust?project_id={project_id}")
    assert retrust_res.status_code == 200
    assert retrust_res.json()["sha256"] == new_sha
    assert retrust_res.json()["skill"]["trusted"] is True

    # Revoke trust via DELETE
    del_res = client.delete("/api/skills/safe-release/trust")
    assert del_res.status_code == 200
    assert del_res.json() == {"name": "safe-release", "trusted": False, "removed": True}

    res4 = client.get(f"/api/skills?project_id={project_id}")
    assert res4.status_code == 200
    assert res4.json()["skills"][0]["trusted"] is False
    assert res4.json()["skills"][0]["trust_status"] == "untrusted"

    # Capabilities / agents / commands endpoints also succeed
    caps = client.get(f"/api/capabilities?project_id={project_id}")
    assert caps.status_code == 200
    assert len(caps.json()["agents"]) >= 1
    assert len(caps.json()["commands"]) >= 1
    assert len(caps.json()["skills"]) == 1
