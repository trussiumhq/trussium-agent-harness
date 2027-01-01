"""Cloud sign-in credentials backed by the operating system key store."""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any

_ALLOWED_KEYRING_BACKENDS = {
    "keyring.backends.macOS",
    "keyring.backends.Windows",
    "keyring.backends.SecretService",
    "keyring.backends.chainer",
    "keyring.backends.kwallet",
}


class CloudCredentialStore:
    """Use Keychain/Credential Manager when available, with a protected legacy fallback.

    ``TRUSSIUM_CREDENTIALS_PATH`` is intentionally retained for tests and headless
    deployments. Normal desktop installs use Python keyring and migrate the
    previous JSON credential file on first access when the OS store is available.
    """

    service = "Trussium Agent Harness"
    account = "cloud-auth"

    def __init__(self, *, path: Path | None = None, keyring_module: Any | None = None) -> None:
        self._override = os.environ.get("TRUSSIUM_CREDENTIALS_PATH", "").strip()
        self.path = Path(self._override) if self._override else path or Path.home() / ".trussium" / "credentials.json"
        self._keyring = keyring_module
        self._backend_module = ""
        if self._keyring is not None:
            try:
                backend = self._keyring.get_keyring()
                module = type(backend).__module__
                if isinstance(module, str):
                    self._backend_module = module
            except Exception:
                self._backend_module = ""
        if not self._override and self._keyring is None:
            try:
                import keyring

                backend = keyring.get_keyring()
                backend_module = backend.__class__.__module__
                if getattr(backend, "priority", 0) > 0 and backend_module in _ALLOWED_KEYRING_BACKENDS:
                    self._keyring = keyring
                    self._backend_module = backend_module
            except Exception:
                self._keyring = None
        self._last_mode = "os_credential_store" if self._keyring is not None else "protected_local_file"

    @property
    def mode(self) -> str:
        return self._last_mode

    @staticmethod
    def _decode(raw: str | None) -> dict[str, Any] | None:
        if not raw:
            return None
        try:
            value = json.loads(raw)
            return value if isinstance(value, dict) else None
        except (ValueError, TypeError):
            return None

    def read(self) -> dict[str, Any] | None:
        if self._keyring is not None:
            try:
                stored = self._decode(self._keyring.get_password(self.service, self.account))
                if stored is not None:
                    self._last_mode = "os_credential_store"
                    return stored
            except Exception:
                self._last_mode = "protected_local_file"
        try:
            legacy = self._decode(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if legacy is not None and self._keyring is not None:
            try:
                self._keyring.set_password(self.service, self.account, json.dumps(legacy))
                self.path.unlink(missing_ok=True)
                self._last_mode = "os_credential_store"
            except Exception:
                # Preserve access when the keychain is locked or unavailable.
                self._last_mode = "protected_local_file"
        return legacy

    def write(self, value: dict[str, Any]) -> str:
        serialized = json.dumps(value, indent=2)
        if self._keyring is not None:
            try:
                self._keyring.set_password(self.service, self.account, serialized)
                self.path.unlink(missing_ok=True)
                self._last_mode = "os_credential_store"
                return "os_credential_store"
            except Exception:
                # A locked keychain should not lose a successful sign-in. Keep
                # the previous per-user protected-file behavior as fallback.
                pass
        self.path.parent.mkdir(parents=True, exist_ok=True)
        try:
            self.path.parent.chmod(0o700)
        except OSError:
            pass
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=self.path.parent,
                prefix=f".{self.path.name}.",
                suffix=".tmp",
                delete=False,
            ) as tmp:
                tmp_path = Path(tmp.name)
                try:
                    os.chmod(tmp_path, 0o600)
                except OSError:
                    pass
                tmp.write(serialized)
                tmp.flush()
                os.fsync(tmp.fileno())
            os.replace(tmp_path, self.path)
            tmp_path = None
        finally:
            if tmp_path is not None:
                try:
                    tmp_path.unlink(missing_ok=True)
                except OSError:
                    pass
        try:
            self.path.chmod(0o600)
        except OSError:
            pass
        self._last_mode = "protected_local_file"
        return "protected_local_file"

    def delete(self) -> None:
        if self._keyring is not None:
            try:
                self._keyring.delete_password(self.service, self.account)
            except Exception:
                pass
        try:
            self.path.unlink(missing_ok=True)
        except OSError:
            pass
