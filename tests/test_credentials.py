from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace

from trussium_agent_harness.credentials import CloudCredentialStore


class FakeKeyring:
    def __init__(self, *, fail_writes: bool = False) -> None:
        self.values: dict[tuple[str, str], str] = {}
        self.fail_writes = fail_writes

    @staticmethod
    def get_keyring() -> SimpleNamespace:
        return SimpleNamespace(priority=1)

    def get_password(self, service: str, account: str) -> str | None:
        return self.values.get((service, account))

    def set_password(self, service: str, account: str, password: str) -> None:
        if self.fail_writes:
            raise RuntimeError("key store is locked")
        self.values[(service, account)] = password

    def delete_password(self, service: str, account: str) -> None:
        if (service, account) not in self.values:
            raise KeyError(account)
        del self.values[(service, account)]


def test_credentials_use_os_store_and_logout_removes_token(tmp_path: Path) -> None:
    keyring = FakeKeyring()
    path = tmp_path / "credentials.json"
    store = CloudCredentialStore(path=path, keyring_module=keyring)
    credentials = {"token": "private-token", "email": "user@example.test"}

    assert store.write(credentials) == "os_credential_store"
    assert store.read() == credentials
    assert not path.exists()
    store.delete()
    assert store.read() is None


def test_legacy_file_migrates_into_os_store(tmp_path: Path) -> None:
    keyring = FakeKeyring()
    path = tmp_path / "credentials.json"
    credentials = {"token": "legacy-token", "email": "user@example.test"}
    path.write_text(json.dumps(credentials), encoding="utf-8")
    store = CloudCredentialStore(path=path, keyring_module=keyring)

    assert store.read() == credentials
    assert not path.exists()
    assert keyring.get_password(store.service, store.account) is not None


def test_locked_os_store_falls_back_to_restricted_file(tmp_path: Path) -> None:
    keyring = FakeKeyring(fail_writes=True)
    path = tmp_path / "credentials.json"
    store = CloudCredentialStore(path=path, keyring_module=keyring)

    assert store.write({"token": "private-token"}) == "protected_local_file"
    assert path.read_text(encoding="utf-8")
    assert path.stat().st_mode & 0o077 == 0


def test_atomic_write_leaves_mode_0600_and_no_temp_files(tmp_path: Path) -> None:
    path = tmp_path / "creds" / "credentials.json"
    store = CloudCredentialStore(path=path)

    assert store.write({"token": "atomic-token"}) == "protected_local_file"
    assert json.loads(path.read_text(encoding="utf-8")) == {"token": "atomic-token"}
    assert path.stat().st_mode & 0o777 == 0o600
    assert [p.name for p in path.parent.iterdir()] == ["credentials.json"]


def test_injected_keyring_derives_backend_module(tmp_path: Path) -> None:
    keyring = FakeKeyring()
    store = CloudCredentialStore(path=tmp_path / "credentials.json", keyring_module=keyring)
    assert store._backend_module == SimpleNamespace.__module__
    assert store._backend_module != "keyring.backends.macOS"


def test_chainer_and_kwallet_backends_are_allowed(monkeypatch, tmp_path: Path) -> None:
    import sys
    import types

    for module_name in ("keyring.backends.chainer", "keyring.backends.kwallet"):
        backend_cls = type("Backend", (), {"__module__": module_name, "priority": 5})
        fake_mod = types.SimpleNamespace(get_keyring=lambda cls=backend_cls: cls())
        monkeypatch.delenv("TRUSSIUM_CREDENTIALS_PATH", raising=False)
        monkeypatch.setitem(sys.modules, "keyring", fake_mod)
        store = CloudCredentialStore(path=tmp_path / "credentials.json")
        assert store.mode == "os_credential_store"
        assert store._backend_module == module_name

    disallowed_cls = type("Backend", (), {"__module__": "keyring.backends.fail", "priority": 5})
    monkeypatch.setitem(sys.modules, "keyring", types.SimpleNamespace(get_keyring=lambda: disallowed_cls()))
    store = CloudCredentialStore(path=tmp_path / "credentials.json")
    assert store.mode == "protected_local_file"
