from __future__ import annotations

import base64
import gzip
import hashlib
import io
import json
import struct
import tarfile
from dataclasses import replace

import pytest
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from backend.app.dahua_backup import (
    DEFAULT_LIMITS,
    PUBLIC_IMOU_MODELS,
    DahuaBackupError,
    import_dahua_backup,
    parse_dahua_backup,
)
from backend.app.models import StreamProfile, Transport

SYNTHETIC_PASSWORD = "test-only-camera-secret"
SYNTHETIC_WIFI_PASSWORD = "test-only-ignored-wifi-secret"
_MODEL_KDF_STRING = (
    "yaojinfucrang,yixitgchuanfei.vhuanglaiwaerqingfemgsheng,"
    "qiangeningerbaiyune.tuiyuanlvzbu,qilingxengzezhizfn;"
    "yeshuilhuhua,guakgzhaolinqhuanzhibi.zimeiju,ebnanbing."
)


def _md5_digest(value: bytes) -> bytes:
    return hashlib.md5(value, usedforsecurity=False).digest()


def _md5_hexdigest(value: bytes) -> str:
    return hashlib.md5(value, usedforsecurity=False).hexdigest()


def _label_key(label: str) -> bytes:
    encoded = label.encode("ascii")
    obfuscated = bytes(value ^ index for index, value in enumerate(encoded, start=1))
    return _md5_hexdigest(obfuscated).encode("ascii")


def _model_key(model: str, *, string_index: int = ord("1") - 1) -> bytes:
    first = _md5_digest(model.encode("ascii") + bytes(16))
    second = _md5_digest(first + _MODEL_KDF_STRING[string_index].encode("ascii"))
    return _md5_hexdigest(second)[8:].encode("ascii").ljust(32, b"\x00")


def _synthetic_config() -> dict[str, object]:
    return {
        "RemoteDevice": {
            "device-a": {
                "Address": "192.168.50.10",
                "Enable": 1,
                "Name": "Wejście",
                "Password": SYNTHETIC_PASSWORD,
                "ProtocolType": "Private",
                "RemoteChannel": 0,
                "RtspPort": 554,
                "UserName": "viewer",
            },
            "device-b": {
                "Address": "192.168.50.10",
                "Enable": 1,
                "Name": "",
                "Password": SYNTHETIC_PASSWORD,
                "ProtocolType": "Onvif",
                "RemoteChannel": 1,
                "RtspPort": 0,
                "UserName": "viewer",
            },
            "device-disabled": {
                "Address": "192.168.50.99",
                "Enable": 0,
                "Name": "Nieaktywna",
                "Password": "test-only-disabled-secret",
                "ProtocolType": "Private",
                "RemoteChannel": 0,
                "RtspPort": 554,
                "UserName": "viewer",
            },
        },
        "RemoteChannel": [
            {"Channel": 0, "Device": "device-a", "Enable": True},
            {"Channel": 1, "Device": "device-b", "Enable": True},
            {
                "Channel": 0,
                "Device": "device-disabled",
                "Enable": False,
            },
        ],
        "AccessPoint": {"wlan0": {"Password": SYNTHETIC_WIFI_PASSWORD, "SSID": "ignored"}},
    }


def _tar_payload(
    config: dict[str, object],
    *,
    extra_members: list[tuple[str, bytes]] | None = None,
) -> bytes:
    intel_config = json.dumps(config, ensure_ascii=False).encode("utf-8")
    tar_buffer = io.BytesIO()
    with tarfile.open(fileobj=tar_buffer, mode="w") as archive:
        _add_tar_file(archive, "Config/Config1", b'{"ignored": true}')
        _add_tar_file(archive, "Config/IntelConfig1", intel_config)
        for name, value in extra_members or []:
            _add_tar_file(archive, name, value)
    return gzip.compress(tar_buffer.getvalue(), mtime=0)


def _add_tar_file(archive: tarfile.TarFile, name: str, value: bytes) -> None:
    member = tarfile.TarInfo(name)
    member.size = len(value)
    archive.addfile(member, io.BytesIO(value))


def _encrypted_backup(
    *,
    aes_key: bytes | None = None,
    config: dict[str, object] | None = None,
    extra_members: list[tuple[str, bytes]] | None = None,
) -> bytes:
    payload = _tar_payload(config or _synthetic_config(), extra_members=extra_members)
    signed = bytes([1]) + struct.pack("<I", len(payload)) + payload
    plaintext = signed + _md5_hexdigest(signed).encode("ascii")
    plaintext += bytes(16 - (len(plaintext) % 16))

    encryptor = Cipher(
        algorithms.AES(aes_key or _label_key("LechangeNVR")),
        modes.ECB(),  # noqa: S305 - required to produce the vendor fixture
    ).encryptor()
    ciphertext = encryptor.update(plaintext) + encryptor.finalize()
    return b"MWPZWJGS1" + base64.b64encode(ciphertext) + b"\x00"


def test_parse_maps_only_enabled_remote_channels_and_masks_secrets() -> None:
    cameras = parse_dahua_backup(_encrypted_backup())

    assert len(cameras) == 2
    assert cameras[0].name == "Wejście"
    assert cameras[0].host == "192.168.50.10"
    assert cameras[0].rtsp_port == 554
    assert cameras[0].channel == 1
    assert cameras[0].stream_profile is StreamProfile.sub
    assert cameras[0].transport is Transport.tcp
    assert cameras[0].username == "viewer"
    assert cameras[0].password.get_secret_value() == SYNTHETIC_PASSWORD

    assert cameras[1].name == "Kamera 2"
    assert cameras[1].host == cameras[0].host
    assert cameras[1].rtsp_port == 554
    assert cameras[1].channel == 2
    assert SYNTHETIC_PASSWORD not in repr(cameras)
    assert SYNTHETIC_WIFI_PASSWORD not in repr(cameras)


@pytest.mark.parametrize(
    ("aes_key", "key", "model"),
    [
        (_label_key("DahuaNVR"), "nvr", None),
        *((_model_key(m), None, m) for m in PUBLIC_IMOU_MODELS),
    ],
)
def test_explicit_public_key_derivations(
    aes_key: bytes, key: str | None, model: str | None
) -> None:
    cameras = import_dahua_backup(_encrypted_backup(aes_key=aes_key), key=key, model=model)

    assert len(cameras) == 2


@pytest.mark.parametrize("model", PUBLIC_IMOU_MODELS)
def test_common_imou_models_are_detected_without_input(model: str) -> None:
    assert len(import_dahua_backup(_encrypted_backup(aes_key=_model_key(model)))) == 2


def test_autodetection_is_bounded_but_explicit_oem_label_is_supported() -> None:
    backup = _encrypted_backup(aes_key=_label_key("SyntheticOEM"))

    with pytest.raises(DahuaBackupError):
        parse_dahua_backup(backup)

    assert len(import_dahua_backup(backup, key="SyntheticOEM")) == 2


@pytest.mark.parametrize(
    "invalid_backup",
    [
        b"NOTDAHUA1AAAA\x00",
        b"MWPZWJGS2AAAA\x00",
        b"MWPZWJGS1not-valid-base64!\x00",
        b"MWPZWJGS1AAAA",
    ],
)
def test_rejects_invalid_envelope(invalid_backup: bytes) -> None:
    with pytest.raises(DahuaBackupError):
        parse_dahua_backup(invalid_backup)


def test_rejects_ciphertext_that_fails_integrity_without_exposing_secret() -> None:
    backup = _encrypted_backup()
    ciphertext = bytearray(base64.b64decode(backup[9:-1], validate=True))
    ciphertext[len(ciphertext) // 2] ^= 1
    corrupted = backup[:9] + base64.b64encode(ciphertext) + b"\x00"

    with pytest.raises(DahuaBackupError) as error:
        parse_dahua_backup(corrupted)

    assert SYNTHETIC_PASSWORD not in str(error.value)


def test_rejects_path_traversal_even_when_target_config_is_valid() -> None:
    backup = _encrypted_backup(extra_members=[("../escape", b"blocked")])

    with pytest.raises(DahuaBackupError, match="Niebezpieczna ścieżka"):
        parse_dahua_backup(backup)


def test_enforces_post_decompression_limit() -> None:
    backup = _encrypted_backup()
    constrained = replace(DEFAULT_LIMITS, max_tar_bytes=512)

    with pytest.raises(DahuaBackupError, match="dekompresji"):
        import_dahua_backup(backup, limits=constrained)


def test_rejects_inconsistent_channel_mapping() -> None:
    config = _synthetic_config()
    channels = config["RemoteChannel"]
    assert isinstance(channels, list)
    channels[0]["Channel"] = 3

    with pytest.raises(DahuaBackupError, match="Niespójne mapowanie"):
        parse_dahua_backup(_encrypted_backup(config=config))
