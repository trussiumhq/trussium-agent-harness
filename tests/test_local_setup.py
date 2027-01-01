from __future__ import annotations

import io
import tarfile
import zipfile
from pathlib import Path

import pytest

from trussium_agent_harness import local_setup


@pytest.mark.parametrize(
    ("system", "machine", "suffix"),
    [
        ("Darwin", "arm64", "macos-11plus-arm64.tar.gz"),
        ("Darwin", "x86_64", "macos-11plus-x86_64.tar.gz"),
        ("Linux", "x86_64", "linux-x86_64.tar.gz"),
        ("Windows", "AMD64", "windows-x86_64.zip"),
    ],
)
def test_archive_suffix(monkeypatch, system, machine, suffix):
    monkeypatch.setattr(local_setup.platform, "system", lambda: system)
    monkeypatch.setattr(local_setup.platform, "machine", lambda: machine)
    assert local_setup._archive_suffix() == suffix


def test_extract_rejects_tar_path_traversal(tmp_path: Path):
    archive = tmp_path / "worker.tar.gz"
    with tarfile.open(archive, "w:gz") as output:
        item = tarfile.TarInfo("../outside")
        data = b"unsafe"
        item.size = len(data)
        output.addfile(item, io.BytesIO(data))
    with pytest.raises(RuntimeError, match="outside its extraction directory"):
        local_setup._extract(archive, tmp_path / "extract")


def test_extract_rejects_zip_path_traversal(tmp_path: Path):
    archive = tmp_path / "worker.zip"
    with zipfile.ZipFile(archive, "w") as output:
        output.writestr("../outside", "unsafe")
    with pytest.raises(RuntimeError, match="outside its extraction directory"):
        local_setup._extract(archive, tmp_path / "extract")


def test_worker_binary_verification_uses_first_install_command(monkeypatch, tmp_path: Path):
    root = tmp_path / "release"
    root.mkdir()
    installer = root / "install-worker.sh"
    installer.touch()
    binary = root / "trussium-mcp-sandbox-rs"
    binary.write_bytes(b"signed release binary")
    manifest = root / "update-manifest.json"
    manifest.write_text("signed envelope", encoding="utf-8")
    (root / "update-public-key.txt").write_text("A" * 43, encoding="ascii")
    calls: list[tuple[object, ...]] = []

    def run(command, **kwargs):
        calls.append((command, kwargs))
        return type("Completed", (), {"returncode": 0})()

    monkeypatch.setattr(local_setup.platform, "system", lambda: "Linux")
    monkeypatch.setattr(local_setup.subprocess, "run", run)
    local_setup._verify_worker_binary(installer)

    command, kwargs = calls[0]
    assert command == [str(binary), "verify-install", str(manifest), str(binary)]
    assert kwargs["env"]["TRUSSIUM_UPDATE_PUBLIC_KEY"] == "A" * 43
    assert kwargs["check"] is False
    assert kwargs["timeout"] == 30


def test_worker_binary_verification_rejects_invalid_signed_release(monkeypatch, tmp_path: Path):
    root = tmp_path / "release"
    root.mkdir()
    installer = root / "install-worker.sh"
    installer.touch()
    (root / "trussium-mcp-sandbox-rs").write_bytes(b"tampered release")
    (root / "update-manifest.json").write_text("invalid", encoding="utf-8")
    (root / "update-public-key.txt").write_text("A" * 43, encoding="ascii")

    monkeypatch.setattr(local_setup.platform, "system", lambda: "Linux")
    monkeypatch.setattr(
        local_setup.subprocess,
        "run",
        lambda *args, **kwargs: type("Completed", (), {"returncode": 1})(),
    )
    with pytest.raises(RuntimeError, match="failed its signed release verification"):
        local_setup._verify_worker_binary(installer)


def test_setup_installs_worker_and_saves_generated_local_token(monkeypatch, tmp_path: Path, capsys):
    calls: list[tuple[object, ...]] = []
    monkeypatch.setattr(local_setup.platform, "system", lambda: "Linux")
    monkeypatch.setattr(local_setup.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(local_setup, "_release_archive", lambda archive: ("v0.2.0", "worker.tar.gz"))
    monkeypatch.setattr(local_setup, "_verify_worker_binary", lambda installer: calls.append(("verify", installer)))
    reads = iter([FileNotFoundError("first install"), ("a" * 64, str(tmp_path / "node.env"))])

    def read_config():
        value = next(reads)
        if isinstance(value, Exception):
            raise value
        return value

    monkeypatch.setattr(local_setup, "_read_local_config", read_config)
    monkeypatch.setattr(local_setup, "_verify_local_worker", lambda token: {"capabilities": ["files", "browser", "desktop"]})
    monkeypatch.setattr(local_setup, "_ensure_harness", lambda: calls.append(("harness",)))
    monkeypatch.setattr(local_setup.webbrowser, "open", lambda url: calls.append(("browser", url)))

    def extract(archive: Path, directory: Path) -> Path:
        installer = directory / "install-worker.sh"
        installer.parent.mkdir(parents=True)
        installer.touch()
        return installer

    monkeypatch.setattr(local_setup, "_extract", extract)

    def run(command, **kwargs):
        calls.append(("installer", command, kwargs["env"].get("TRUSSIUM_INSTALL_LOCAL_ONLY")))
        return type("Completed", (), {"returncode": 0})()

    monkeypatch.setattr(local_setup.subprocess, "run", run)

    class Response:
        status_code = 200

        def raise_for_status(self):
            return None

        def json(self):
            return {"capabilities": ["files", "browser", "desktop"]}

    class Client:
        def __init__(self, **kwargs):
            calls.append(("client", kwargs))

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def put(self, path, json):
            calls.append(("settings", path, json))
            return Response()

        def get(self, path, headers):
            calls.append(("verify-worker", path, headers))
            return Response()

    monkeypatch.setattr(local_setup.httpx, "Client", Client)
    assert local_setup.setup_local_worker() == 0
    assert ("verify",) in [call[:1] for call in calls]
    assert any(call[0] == "installer" and call[2] == "1" for call in calls)
    saved = next(call[2] for call in calls if call[0] == "settings")
    assert saved["mcp_sandbox_url"] == "http://127.0.0.1:8080/v1/mcp"
    assert saved["mcp_sandbox_token"] == "a" * 64
    assert any(call[0] == "harness" for call in calls)
    assert "computer tools are installed" in capsys.readouterr().out.lower()


def test_setup_uses_bundled_worker_and_is_quiet_for_native_app(monkeypatch, tmp_path: Path):
    calls: list[tuple[object, ...]] = []
    worker_dir = tmp_path / "bundled-worker"
    worker_dir.mkdir()
    installer = worker_dir / "install-worker.sh"
    installer.touch()
    monkeypatch.setattr(local_setup.platform, "system", lambda: "Linux")
    monkeypatch.setattr(local_setup, "_release_archive", lambda archive: pytest.fail("native setup must not download a release"))
    monkeypatch.setattr(local_setup, "_verify_worker_binary", lambda path: calls.append(("verify-bundle", path)))
    monkeypatch.setattr(local_setup, "_ensure_harness", lambda: calls.append(("harness",)))
    monkeypatch.setenv("TRUSSIUM_BUNDLED_WORKER_DIR", str(worker_dir))
    monkeypatch.setenv("TRUSSIUM_INSTALL_WORKSPACE", str(tmp_path / "workspace"))
    monkeypatch.setenv("TRUSSIUM_SETUP_NO_OPEN", "1")
    reads = iter([FileNotFoundError("first install"), ("b" * 64, str(tmp_path / "node.env"))])

    def read_config():
        value = next(reads)
        if isinstance(value, Exception):
            raise value
        return value

    monkeypatch.setattr(local_setup, "_read_local_config", read_config)
    monkeypatch.setattr(local_setup, "_verify_local_worker", lambda token: {"capabilities": ["files"]})
    monkeypatch.setattr(local_setup.webbrowser, "open", lambda _: pytest.fail("native setup must not open a browser"))

    class Response:
        status_code = 200

        def raise_for_status(self):
            return None

        def json(self):
            return {"capabilities": ["files"]}

    class Client:
        def __init__(self, **kwargs):
            calls.append(("client", kwargs))

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def put(self, path, json):
            calls.append(("settings", path, json))
            return Response()

    def run(command, **kwargs):
        calls.append(("installer", command, kwargs["env"].get("TRUSSIUM_INSTALL_WORKSPACE")))

    monkeypatch.setattr(local_setup.subprocess, "run", run)
    monkeypatch.setattr(local_setup.httpx, "Client", Client)
    assert local_setup.setup_local_worker() == 0
    assert any(call[0] == "installer" and call[2] == str(tmp_path / "workspace") for call in calls)
    assert any(call[0] == "settings" for call in calls)
