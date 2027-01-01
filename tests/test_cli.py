from trussium_agent_harness.cli import _asset_suffixes, main


def test_cli_help(capsys):
    try:
        main(["--help"])
    except SystemExit as exc:
        assert exc.code == 0
    assert "Run the local Trussium Agent Harness service" in capsys.readouterr().out


def test_cli_version(capsys):
    try:
        main(["--version"])
    except SystemExit as exc:
        assert exc.code == 0
    assert capsys.readouterr().out.strip()


def test_desktop_install_is_explicit():
    assert _asset_suffixes()


def test_setup_help_describes_integrated_worker_install(capsys):
    try:
        main(["setup", "--help"])
    except SystemExit as exc:
        assert exc.code == 0
    output = capsys.readouterr().out
    assert "Set up the local Trussium MCP Sandbox worker" in output
    assert "No environment variables or copied credentials are required" in output


def test_download_desktop_fails_closed_when_checksum_manifest_missing(monkeypatch, tmp_path):
    import io
    import json
    import pytest
    from trussium_agent_harness import cli

    monkeypatch.setattr(cli.platform, "system", lambda: "Linux")
    monkeypatch.setattr(cli.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(cli.Path, "home", lambda: tmp_path)
    release = {
        "tag_name": "v1.0.0",
        "draft": False,
        "prerelease": False,
        "assets": [
            {
                "name": "Trussium-linux-x64.AppImage",
                "browser_download_url": "https://example.test/Trussium-linux-x64.AppImage",
            }
        ],
    }

    class FakeResp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    monkeypatch.setattr(cli.urllib.request, "urlopen", lambda req, timeout=20: FakeResp(json.dumps(release).encode()))
    with pytest.raises(RuntimeError, match="missing the required SHA-256 checksum manifest"):
        cli._download_desktop("https://example.test/download")
    assert not (tmp_path / "Downloads").exists()


def test_download_desktop_fails_closed_when_checksum_entry_missing(monkeypatch, tmp_path):
    import io
    import json
    import pytest
    from trussium_agent_harness import cli

    monkeypatch.setattr(cli.platform, "system", lambda: "Linux")
    monkeypatch.setattr(cli.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(cli.Path, "home", lambda: tmp_path)
    release = {
        "tag_name": "v1.0.0",
        "draft": False,
        "prerelease": False,
        "assets": [
            {
                "name": "Trussium-linux-x64.AppImage",
                "browser_download_url": "https://example.test/Trussium-linux-x64.AppImage",
            },
            {
                "name": "SHA256SUMS-linux.txt",
                "browser_download_url": "https://example.test/SHA256SUMS-linux.txt",
            },
        ],
    }

    class FakeResp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def fake_urlopen(req, timeout=20):
        url = req.full_url if hasattr(req, "full_url") else str(req)
        if url == cli.RELEASE_API:
            return FakeResp(json.dumps(release).encode())
        if url.endswith("SHA256SUMS-linux.txt"):
            return FakeResp(b"a" * 64 + b"  other-file.deb\n")
        pytest.fail(f"Must not download installer without checksum entry: {url}")

    monkeypatch.setattr(cli.urllib.request, "urlopen", fake_urlopen)
    with pytest.raises(RuntimeError, match="does not include a valid SHA-256 entry"):
        cli._download_desktop("https://example.test/download")


def test_download_desktop_fails_closed_on_checksum_mismatch_and_cleans_file(monkeypatch, tmp_path):
    import io
    import json
    import pytest
    from trussium_agent_harness import cli

    monkeypatch.setattr(cli.platform, "system", lambda: "Linux")
    monkeypatch.setattr(cli.platform, "machine", lambda: "x86_64")
    monkeypatch.setattr(cli.Path, "home", lambda: tmp_path)
    asset_name = "Trussium-linux-x64.AppImage"
    release = {
        "tag_name": "v1.0.0",
        "draft": False,
        "prerelease": False,
        "assets": [
            {"name": asset_name, "browser_download_url": f"https://example.test/{asset_name}"},
            {"name": "SHA256SUMS-linux.txt", "browser_download_url": "https://example.test/SHA256SUMS-linux.txt"},
        ],
    }

    class FakeResp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def fake_urlopen(req, timeout=20):
        assert req.get_header("User-agent") == "Trussium-Agent-Harness"
        url = req.full_url
        if url == cli.RELEASE_API:
            return FakeResp(json.dumps(release).encode())
        if url.endswith("SHA256SUMS-linux.txt"):
            return FakeResp(("0" * 64 + f"  {asset_name}\n").encode())
        assert timeout == 60
        return FakeResp(b"tampered payload")

    monkeypatch.setattr(cli.urllib.request, "urlopen", fake_urlopen)
    with pytest.raises(RuntimeError, match="checksum verification failed"):
        cli._download_desktop("https://example.test/download")
    assert not (tmp_path / "Downloads" / asset_name).exists()
