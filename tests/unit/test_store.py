from __future__ import annotations

import json

import pytest
from pydantic import SecretStr

from backend.app.crypto import CredentialCipher
from backend.app.models import CameraCreate, CameraUpdate
from backend.app.settings import Settings
from backend.app.store import CameraNotFoundError, CameraStore


@pytest.mark.asyncio
async def test_store_encrypts_credentials_and_round_trips(tmp_path):
    settings = Settings(data_dir=tmp_path)
    store = CameraStore(settings, CredentialCipher(settings))
    created = await store.add(
        CameraCreate(
            name="Ogród",
            host="192.168.77.121",
            username="camera-user",
            password=SecretStr("very-secret-password"),
        )
    )

    raw = settings.camera_store_path.read_text(encoding="utf-8")
    assert "very-secret-password" not in raw
    assert "camera-user" not in raw
    document = json.loads(raw)
    assert document["formatVersion"] == 1

    loaded = await store.get(created.id)
    assert loaded.username == "camera-user"
    assert loaded.password == "very-secret-password"


def test_managed_mode_creates_and_reuses_volume_master_key(tmp_path):
    settings = Settings(
        data_dir=tmp_path,
        platform_mode="managed",
        jwt_issuer="portal-control-api",
        jwt_audience="imou-camera-viewer",
        jwt_jwks_url="http://control-api:8000/.well-known/jwks.json",
        platform_notifications_url=(
            "http://control-api:8000/internal/v1/services/"
            "imou-camera-viewer/notifications"
        ),
        service_token_file="/run/portal-secrets/notification_credential",
        platform_origin="http://192.168.77.224:8080",
    )
    first = CredentialCipher(settings)
    ciphertext = first.encrypt("camera-secret")

    assert settings.fallback_master_key_path.is_file()
    assert settings.fallback_master_key_path.stat().st_mode & 0o777 == 0o600
    assert CredentialCipher(settings).decrypt(ciphertext) == "camera-secret"


@pytest.mark.asyncio
async def test_update_without_password_preserves_existing_secret(tmp_path):
    settings = Settings(data_dir=tmp_path)
    store = CameraStore(settings, CredentialCipher(settings))
    created = await store.add(
        CameraCreate(
            name="Garaż",
            host="192.168.77.122",
            username="admin",
            password=SecretStr("old-secret"),
        )
    )
    updated = await store.update(created.id, CameraUpdate(name="Brama garażowa"))
    assert updated.name == "Brama garażowa"
    assert updated.password == "old-secret"


@pytest.mark.asyncio
async def test_delete_unknown_camera_is_explicit(tmp_path):
    from uuid import uuid4

    settings = Settings(data_dir=tmp_path)
    store = CameraStore(settings, CredentialCipher(settings))
    with pytest.raises(CameraNotFoundError):
        await store.delete(uuid4())


@pytest.mark.asyncio
async def test_replace_many_commits_replacements_and_keeps_unrelated_camera(tmp_path):
    settings = Settings(data_dir=tmp_path)
    store = CameraStore(settings, CredentialCipher(settings))
    old, unrelated = await store.add_many(
        [
            CameraCreate(
                name="Stara",
                host="192.168.77.130",
                channel=1,
                username="viewer",
                password=SecretStr("old-secret"),
            ),
            CameraCreate(
                name="Inna",
                host="192.168.77.131",
                channel=1,
                username="viewer",
                password=SecretStr("other-secret"),
            ),
        ]
    )
    replacements, removed = await store.replace_many(
        [
            CameraCreate(
                name="Nowa",
                host="192.168.77.130",
                channel=1,
                username="viewer",
                password=SecretStr("new-secret"),
            )
        ],
        {("192.168.77.130", 554, 1)},
    )

    persisted = await store.list()
    assert [camera.id for camera in removed] == [old.id]
    assert any(camera.id == unrelated.id for camera in persisted)
    assert any(camera.id == replacements[0].id for camera in persisted)
    assert all(camera.id != old.id for camera in persisted)


def test_an_empty_key_file_left_by_a_failed_first_start_is_replaced(tmp_path):
    settings = Settings(data_dir=tmp_path)
    settings.fallback_master_key_path.parent.mkdir(parents=True, exist_ok=True)
    settings.fallback_master_key_path.write_bytes(b"")

    cipher = CredentialCipher(settings)

    assert settings.fallback_master_key_path.read_bytes().strip()
    assert CredentialCipher(settings).decrypt(cipher.encrypt("x")) == "x"
    assert sorted(p.name for p in settings.fallback_master_key_path.parent.iterdir()) == [
        settings.fallback_master_key_path.name
    ]


def test_a_failed_key_write_leaves_no_key_file_behind(tmp_path, monkeypatch):
    import os

    settings = Settings(data_dir=tmp_path)
    real_fsync = os.fsync

    def full_disk(fd):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(os, "fsync", full_disk)
    with pytest.raises(OSError):
        CredentialCipher(settings)
    assert not settings.fallback_master_key_path.exists()
    assert list(settings.fallback_master_key_path.parent.iterdir()) == []

    monkeypatch.setattr(os, "fsync", real_fsync)
    assert CredentialCipher(settings).decrypt(CredentialCipher(settings).encrypt("y")) == "y"


def test_a_corrupt_key_file_is_never_replaced(tmp_path):
    from backend.app.crypto import SecretStoreError

    settings = Settings(data_dir=tmp_path)
    settings.fallback_master_key_path.parent.mkdir(parents=True, exist_ok=True)
    settings.fallback_master_key_path.write_bytes(b"not-a-key")
    with pytest.raises(SecretStoreError):
        CredentialCipher(settings)
    assert settings.fallback_master_key_path.read_bytes() == b"not-a-key"
