from __future__ import annotations

import asyncio
import builtins
import json
import os
import tempfile
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

from .crypto import CredentialCipher, SecretStoreError
from .models import CameraCreate, CameraRecord, CameraUpdate
from .settings import Settings


class CameraNotFoundError(KeyError):
    pass


class CameraStore:
    FORMAT_VERSION = 1

    def __init__(self, settings: Settings, cipher: CredentialCipher):
        self.path = settings.camera_store_path
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._cipher = cipher
        self._lock = asyncio.Lock()
        if not self.path.exists():
            self._write_sync([])
        # Fail fast on malformed or undecryptable persistent data.
        self._read_sync()

    async def list(self) -> builtins.list[CameraRecord]:
        async with self._lock:
            return self._read_sync()

    async def get(self, camera_id: UUID) -> CameraRecord:
        cameras = await self.list()
        for camera in cameras:
            if camera.id == camera_id:
                return camera
        raise CameraNotFoundError(str(camera_id))

    async def add(self, payload: CameraCreate) -> CameraRecord:
        record = CameraRecord(
            **payload.model_dump(exclude={"password"}),
            password=payload.password.get_secret_value(),
        )
        async with self._lock:
            cameras = self._read_sync()
            cameras.append(record)
            self._write_sync(cameras)
        return record

    async def add_many(
        self, payloads: builtins.list[CameraCreate]
    ) -> builtins.list[CameraRecord]:
        records = [
            CameraRecord(
                **payload.model_dump(exclude={"password"}),
                password=payload.password.get_secret_value(),
            )
            for payload in payloads
        ]
        async with self._lock:
            cameras = self._read_sync()
            cameras.extend(records)
            self._write_sync(cameras)
        return records

    async def update(self, camera_id: UUID, payload: CameraUpdate) -> CameraRecord:
        async with self._lock:
            cameras = self._read_sync()
            for index, current in enumerate(cameras):
                if current.id != camera_id:
                    continue
                changes = payload.model_dump(exclude_unset=True, exclude={"password"})
                if payload.password is not None:
                    changes["password"] = payload.password.get_secret_value()
                changes["updated_at"] = datetime.now(UTC)
                updated = current.model_copy(update=changes)
                cameras[index] = updated
                self._write_sync(cameras)
                return updated
        raise CameraNotFoundError(str(camera_id))

    async def delete(self, camera_id: UUID) -> CameraRecord:
        async with self._lock:
            cameras = self._read_sync()
            for index, current in enumerate(cameras):
                if current.id == camera_id:
                    removed = cameras.pop(index)
                    self._write_sync(cameras)
                    return removed
        raise CameraNotFoundError(str(camera_id))

    async def replace_many(
        self,
        payloads: builtins.list[CameraCreate],
        matching_keys: set[tuple[str, int, int]],
    ) -> tuple[builtins.list[CameraRecord], builtins.list[CameraRecord]]:
        records = [
            CameraRecord(
                **payload.model_dump(exclude={"password"}),
                password=payload.password.get_secret_value(),
            )
            for payload in payloads
        ]
        async with self._lock:
            cameras = self._read_sync()
            kept: builtins.list[CameraRecord] = []
            removed: builtins.list[CameraRecord] = []
            for camera in cameras:
                key = (camera.host, camera.rtsp_port, camera.channel)
                if key in matching_keys:
                    removed.append(camera)
                else:
                    kept.append(camera)
            self._write_sync([*kept, *records])
            return records, removed

    async def replace_all(
        self, payloads: builtins.list[CameraCreate]
    ) -> tuple[builtins.list[CameraRecord], builtins.list[CameraRecord]]:
        records = [
            CameraRecord(
                **payload.model_dump(exclude={"password"}),
                password=payload.password.get_secret_value(),
            )
            for payload in payloads
        ]
        async with self._lock:
            removed = self._read_sync()
            self._write_sync(records)
        return records, removed

    def _read_sync(self) -> builtins.list[CameraRecord]:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise RuntimeError("Magazyn kamer jest uszkodzony") from exc
        if not isinstance(raw, dict):
            raise RuntimeError("Magazyn kamer ma nieprawidłowy format")
        if raw.get("formatVersion") != self.FORMAT_VERSION:
            raise RuntimeError("Nieobsługiwana wersja magazynu kamer")
        records: builtins.list[CameraRecord] = []
        for item in raw.get("cameras", []):
            item = dict(item)
            try:
                item["username"] = self._cipher.decrypt(item.pop("usernameEncrypted"))
                item["password"] = self._cipher.decrypt(item.pop("passwordEncrypted"))
                records.append(CameraRecord.model_validate(item))
            except (KeyError, SecretStoreError, ValueError) as exc:
                raise RuntimeError("Nie można odczytać rekordu kamery") from exc
        return records

    def _write_sync(self, cameras: builtins.list[CameraRecord]) -> None:
        encoded: builtins.list[dict[str, object]] = []
        for record in cameras:
            item = record.model_dump(mode="json", exclude={"username", "password"})
            item["usernameEncrypted"] = self._cipher.encrypt(record.username)
            item["passwordEncrypted"] = self._cipher.encrypt(record.password)
            encoded.append(item)
        document = {"formatVersion": self.FORMAT_VERSION, "cameras": encoded}
        payload = json.dumps(document, ensure_ascii=False, indent=2) + "\n"
        descriptor, temporary_name = tempfile.mkstemp(
            dir=self.path.parent, prefix=".cameras-", suffix=".tmp"
        )
        temporary = Path(temporary_name)
        try:
            os.fchmod(descriptor, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, self.path)
        finally:
            temporary.unlink(missing_ok=True)
