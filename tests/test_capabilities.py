from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from trussium_agent_harness.capabilities import (
    discover_skills,
    parse_slash_command,
    select_agent_model,
)
from trussium_agent_harness.server import create_app
from trussium_agent_harness.store import HarnessStore


def test_skill_discovery(tmp_path: Path) -> None:
    skill_dir = tmp_path / ".trussium" / "skills" / "deploy-check"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: deploy-check\ndescription: Verify build before deploy\n---\nRun npm run build.\n",
        encoding="utf-8",
    )
    skills = discover_skills(project_root=tmp_path)
    assert any(
        s.name == "deploy-check" and s.description == "Verify build before deploy" for s in skills
    )


def test_skill_discovery_precedence_duplicates_and_malformed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project_root = tmp_path / "project"
    home_root = tmp_path / "home"
    for root, description in (
        (project_root, "project copy"),
        (home_root, "home copy"),
    ):
        skill = root / ".trussium" / "skills" / "shared"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text(
            f"---\nname: shared\ndescription: {description}\n---\n", encoding="utf-8"
        )
    malformed = project_root / ".trussium" / "skills" / "malformed"
    malformed.mkdir(parents=True)
    (malformed / "SKILL.md").write_text("not frontmatter", encoding="utf-8")
    monkeypatch.setattr(Path, "home", lambda: home_root)

    skills = discover_skills(project_root=project_root)
    assert [(skill.name, skill.description) for skill in skills] == [
        ("malformed", ""),
        ("shared", "project copy"),
    ]


def test_capability_and_auth_callback_api(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    credentials = tmp_path / "credentials.json"
    monkeypatch.setenv("TRUSSIUM_CREDENTIALS_PATH", str(credentials))
    skill_dir = tmp_path / ".trussium" / "skills" / "sample"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: sample\ndescription: Sample skill\n---\n", encoding="utf-8"
    )
    store = HarnessStore(tmp_path / "harness.db")
    from trussium_agent_harness.store import ProjectCreate

    project = store.create_project(
        ProjectCreate(name="test", folder_path=str(tmp_path), target="local")
    )
    app = create_app(store=store)
    try:
        with TestClient(app) as client:
            agents = client.get("/api/agents")
            commands = client.get("/api/commands")
            skills = client.get("/api/skills", params={"project_id": project.id})
            assert agents.status_code == commands.status_code == skills.status_code == 200
            assert {item["name"] for item in agents.json()["agents"]} >= {
                "research",
                "reviewer",
                "coder",
            }
            assert {item["name"] for item in commands.json()["commands"]} >= {
                "goal",
                "plan",
                "review",
                "help",
            }
            assert skills.json()["skills"] == [
                {
                    "name": "sample",
                    "description": "Sample skill",
                    "path": str(skill_dir / "SKILL.md"),
                }
            ]
            response = client.get(
                "/api/auth/callback?token=secret&email=person%40example.com",
                follow_redirects=False,
            )
            assert response.status_code == 307
            assert response.headers["location"] == "/"
            assert credentials.exists()
            assert client.get("/api/auth/status").json()["email"] == "person@example.com"
    finally:
        store.close()


def test_command_parser() -> None:
    assert parse_slash_command("/plan add auth") == ("plan", "add auth")
    assert parse_slash_command("/help") == ("help", "")
    assert parse_slash_command("normal prompt") is None


def test_subagent_routing() -> None:
    models = ["qwen2.5-coder:7b", "gemini-3.5-flash-lite"]
    assert select_agent_model("research", models, routing_profile="balanced") == "qwen2.5-coder:7b"
    assert select_agent_model("coder", models, routing_profile="pinned") == "qwen2.5-coder:7b"
