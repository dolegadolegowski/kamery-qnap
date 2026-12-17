from __future__ import annotations

import os

from cryptography.fernet import Fernet, InvalidToken

from .settings import Settings


class SecretStoreError(RuntimeError):
    pass


class CredentialCipher:
    def __init__(self, settings: Settings):
        self._settings = settings
        self._fernet = Fernet(self._load_or_create_key())

    def _load_or_create_key(self) -> bytes:
        configured = self._settings.master_key_file
        key_path = configured or self._settings.fallback_master_key_path
        if key_path.exists():
            try:
                key = key_path.read_bytes().strip()
            except OSError as exc:
                raise SecretStoreError("Nieprawidłowy plik klucza szyfrowania") from exc
            if not key and configured is None:
                # an empty key file is left by a first start that could not write it
                # (a full disk): nothing can have been encrypted with it, so make a new one
                key_path.unlink(missing_ok=True)
            else:
                try:
                    Fernet(key)
                except ValueError as exc:
                    raise SecretStoreError("Nieprawidłowy plik klucza szyfrowania") from exc
                return key

        if configured is not None:
            raise SecretStoreError("Brak wymaganego pliku klucza szyfrowania")

        key_path.parent.mkdir(parents=True, exist_ok=True)
        key = Fernet.generate_key()
        # written in full to a temporary file first and linked into place only then,
        # so a failed write never leaves a half-written key behind
        temporary = key_path.with_name(f".{key_path.name}.{os.getpid()}.tmp")
        temporary.unlink(missing_ok=True)
        try:
            descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(key + b"\n")
                handle.flush()
                os.fsync(handle.fileno())
            try:
                os.link(temporary, key_path)
            except FileExistsError:
                # another process created it first: use that one
                return key_path.read_bytes().strip()
            except OSError:
                # a filesystem without hard links: the file is complete, so a rename
                # still never leaves a partial key
                os.replace(temporary, key_path)
        finally:
            temporary.unlink(missing_ok=True)
        return key

    def encrypt(self, value: str) -> str:
        return self._fernet.encrypt(value.encode("utf-8")).decode("ascii")

    def decrypt(self, value: str) -> str:
        try:
            return self._fernet.decrypt(value.encode("ascii")).decode("utf-8")
        except (InvalidToken, UnicodeError, ValueError) as exc:
            raise SecretStoreError("Nie można odszyfrować danych kamery") from exc
