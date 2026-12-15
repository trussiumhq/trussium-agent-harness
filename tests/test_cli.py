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
