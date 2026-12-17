from __future__ import annotations

import base64
import binascii
import gzip
import hashlib
import hmac
import io
import json
import re
import struct
import tarfile
from dataclasses import dataclass
from typing import Any

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from pydantic import SecretStr, ValidationError

from .models import CameraCreate, StreamProfile, Transport

MAGIC = b"MWPZWJGS"
ENVELOPE_VERSION = b"1"
PAYLOAD_VERSION = 1
INTEL_CONFIG_PATH = "Config/IntelConfig1"
# common Imou recorder models tried when no key or model is given (public catalogue
# names). The web import and BOOTSTRAP_BACKUP_FILE pass neither, so a recorder whose
# backup is keyed by another model needs that model added here; key= and model= of
# import_dahua_backup are reachable only from Python.
PUBLIC_IMOU_MODELS = (
    "NVR1104HS-W-S2",
    "NVR1108HS-W-S2",
    "NVR1104HS-S3/H",
    "NVR1108HS-S3/H",
)

_HEX_MD5 = re.compile(rb"[0-9a-fA-F]{32}\Z")
_SUPPORTED_PROTOCOLS = {"private", "onvif"}
_MODEL_KDF_STRING = (
    "yaojinfucrang,yixitgchuanfei.vhuanglaiwaerqingfemgsheng,"
    "qiangeningerbaiyune.tuiyuanlvzbu,qilingxengzezhizfn;"
    "yeshuilhuhua,guakgzhaolinqhuanzhibi.zimeiju,ebnanbing."
)


class DahuaBackupError(ValueError):
    """The supplied backup cannot be safely decoded or mapped to cameras."""


@dataclass(frozen=True, slots=True)
class DahuaBackupLimits:
    max_backup_bytes: int = 8 * 1024 * 1024
    max_encrypted_bytes: int = 6 * 1024 * 1024
    max_compressed_payload_bytes: int = 8 * 1024 * 1024
    max_tar_bytes: int = 16 * 1024 * 1024
    max_tar_members: int = 64
    max_member_bytes: int = 4 * 1024 * 1024
    max_json_bytes: int = 4 * 1024 * 1024
    max_json_depth: int = 64
    max_json_nodes: int = 200_000
    max_cameras: int = 64


DEFAULT_LIMITS = DahuaBackupLimits()


def parse_dahua_backup(
    content: bytes,
    *,
    key: str | None = None,
    model: str | None = None,
    limits: DahuaBackupLimits = DEFAULT_LIMITS,
) -> list[CameraCreate]:
    """Public API used by the HTTP layer; see :func:`import_dahua_backup`."""

    return import_dahua_backup(content, key=key, model=model, limits=limits)


def import_dahua_backup(
    backup: bytes,
    *,
    key: str | None = None,
    model: str | None = None,
    limits: DahuaBackupLimits = DEFAULT_LIMITS,
) -> list[CameraCreate]:
    """Decode an Imou/Dahua NVR backup entirely in memory.

    ``key`` is a logical OEM key label. The alias ``nvr`` selects the
    historical Dahua NVR derivation. ``model`` selects the public Dahua
    model KDF. When neither is supplied, detection is deliberately limited
    to LechangeNVR, nvr and :data:`PUBLIC_IMOU_MODELS`.

    Only ``Config/IntelConfig1`` is read. Enabled ``RemoteChannel`` entries
    are joined to ``RemoteDevice`` and returned as ``CameraCreate`` models.
    The function never writes decrypted bytes and performs no logging.
    """

    ciphertext = _decode_envelope(backup, limits)
    payload = _decrypt_payload(ciphertext, key=key, model=model, limits=limits)
    config_bytes = _read_intel_config(payload, limits)
    config = _load_json_config(config_bytes, limits)
    return _map_cameras(config, limits)


def _decode_envelope(backup: bytes, limits: DahuaBackupLimits) -> bytes:
    if not isinstance(backup, bytes):
        raise TypeError("backup must be bytes")
    if not backup or len(backup) > limits.max_backup_bytes:
        raise DahuaBackupError("Nieprawidłowy rozmiar backupu")
    if len(backup) < len(MAGIC) + 3 or backup[: len(MAGIC)] != MAGIC:
        raise DahuaBackupError("Nieobsługiwany format backupu")
    if backup[len(MAGIC) : len(MAGIC) + 1] != ENVELOPE_VERSION:
        raise DahuaBackupError("Nieobsługiwana wersja backupu")

    encoded = backup[len(MAGIC) + 1 :]
    if not encoded.endswith(b"\x00") or b"\x00" in encoded[:-1]:
        raise DahuaBackupError("Nieprawidłowe zakończenie backupu")
    encoded = encoded[:-1]
    if not encoded:
        raise DahuaBackupError("Backup nie zawiera danych")

    try:
        ciphertext = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise DahuaBackupError("Nieprawidłowe kodowanie Base64") from None
    if not ciphertext or len(ciphertext) > limits.max_encrypted_bytes or len(ciphertext) % 16 != 0:
        raise DahuaBackupError("Nieprawidłowy blok szyfrowany")
    return ciphertext


def _decrypt_payload(
    ciphertext: bytes,
    *,
    key: str | None,
    model: str | None,
    limits: DahuaBackupLimits,
) -> bytes:
    for aes_key in _candidate_keys(key=key, model=model):
        try:
            decryptor = Cipher(
                algorithms.AES(aes_key),
                modes.ECB(),  # noqa: S305
            ).decryptor()
            plaintext = decryptor.update(ciphertext) + decryptor.finalize()
        except ValueError:
            continue
        payload = _validated_payload(plaintext, limits)
        if payload is not None:
            return payload
    raise DahuaBackupError("Nie można zweryfikować backupu dla podanego klucza")


def _validated_payload(plaintext: bytes, limits: DahuaBackupLimits) -> bytes | None:
    if len(plaintext) < 1 + 4 + 32 + 1:
        return None
    if plaintext[0] != PAYLOAD_VERSION:
        return None

    payload_size = struct.unpack_from("<I", plaintext, 1)[0]
    if payload_size > limits.max_compressed_payload_bytes:
        return None
    payload_end = 5 + payload_size
    digest_end = payload_end + 32
    if digest_end >= len(plaintext):
        return None

    provided_digest = plaintext[payload_end:digest_end]
    padding = plaintext[digest_end:]
    if not _HEX_MD5.fullmatch(provided_digest):
        return None
    if not 1 <= len(padding) <= 16 or any(padding):
        return None

    signed = plaintext[:payload_end]
    calculated = _md5_hexdigest(signed).encode("ascii")
    if not hmac.compare_digest(provided_digest.lower(), calculated):
        return None
    return plaintext[5:payload_end]


def _candidate_keys(*, key: str | None, model: str | None) -> list[bytes]:
    candidates: list[bytes] = []
    if key is None and model is None:
        candidates.extend(
            (
                _derive_label_key("LechangeNVR"),
                _derive_label_key("DahuaNVR"),
            )
        )
        for public_model in PUBLIC_IMOU_MODELS:
            candidates.extend(_derive_model_keys(public_model))
    else:
        if key is not None:
            logical_key = _validated_material(key)
            label = "DahuaNVR" if logical_key.casefold() == "nvr" else logical_key
            candidates.append(_derive_label_key(label))
        if model is not None:
            candidates.extend(_derive_model_keys(_validated_material(model)))

    unique: list[bytes] = []
    seen: set[bytes] = set()
    for candidate in candidates:
        if candidate not in seen:
            seen.add(candidate)
            unique.append(candidate)
    if not unique:
        raise DahuaBackupError("Brak klucza do odszyfrowania backupu")
    return unique


def _validated_material(value: str) -> str:
    if not isinstance(value, str):
        raise DahuaBackupError("Nieprawidłowy klucz lub model backupu")
    value = value.strip()
    if not 1 <= len(value) <= 128 or "\x00" in value:
        raise DahuaBackupError("Nieprawidłowy klucz lub model backupu")
    try:
        value.encode("ascii")
    except UnicodeEncodeError:
        raise DahuaBackupError("Nieprawidłowy klucz lub model backupu") from None
    return value


def _derive_label_key(label: str) -> bytes:
    raw = label.encode("ascii")
    obfuscated = bytes(byte ^ index for index, byte in enumerate(raw, start=1))
    return _md5_hexdigest(obfuscated).encode("ascii")


def _derive_model_keys(model: str) -> list[bytes]:
    # NVR exports use ASCII "1" in the envelope, while older model-based
    # code treated the same version as numeric 1. Supporting both bounded
    # interpretations avoids an unbounded key search.
    return [
        _derive_model_key(model, string_index=ord("1") - 1),
        _derive_model_key(model, string_index=0),
    ]


def _derive_model_key(model: str, *, string_index: int) -> bytes:
    raw_model = model.encode("ascii")
    first = _md5_digest(raw_model + bytes(16))
    second = _md5_digest(first + _MODEL_KDF_STRING[string_index].encode("ascii"))
    final_hex = _md5_hexdigest(second)[8:].encode("ascii")
    return final_hex.ljust(32, b"\x00")


def _md5_digest(value: bytes) -> bytes:
    return hashlib.md5(value, usedforsecurity=False).digest()


def _md5_hexdigest(value: bytes) -> str:
    return hashlib.md5(value, usedforsecurity=False).hexdigest()


def _read_intel_config(payload: bytes, limits: DahuaBackupLimits) -> bytes:
    if not payload.startswith(b"\x1f\x8b"):
        raise DahuaBackupError("Odszyfrowany payload nie jest archiwum gzip")

    try:
        with gzip.GzipFile(fileobj=io.BytesIO(payload), mode="rb") as archive:
            tar_bytes = archive.read(limits.max_tar_bytes + 1)
    except (EOFError, OSError):
        raise DahuaBackupError("Uszkodzone archiwum gzip") from None
    if len(tar_bytes) > limits.max_tar_bytes:
        raise DahuaBackupError("Archiwum po dekompresji jest zbyt duże")

    try:
        with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:") as archive:
            members = archive.getmembers()
            if len(members) > limits.max_tar_members:
                raise DahuaBackupError("Archiwum zawiera zbyt wiele plików")

            target: tarfile.TarInfo | None = None
            total_size = 0
            for member in members:
                _validate_tar_member(member, limits)
                if member.isfile():
                    total_size += member.size
                    if total_size > limits.max_tar_bytes:
                        raise DahuaBackupError("Zawartość archiwum jest zbyt duża")
                if member.name == INTEL_CONFIG_PATH:
                    if target is not None or not member.isfile():
                        raise DahuaBackupError("Niejednoznaczny plik konfiguracji")
                    target = member

            if target is None:
                raise DahuaBackupError("Brak konfiguracji kamer w backupie")
            if target.size > limits.max_json_bytes:
                raise DahuaBackupError("Konfiguracja JSON jest zbyt duża")
            extracted = archive.extractfile(target)
            if extracted is None:
                raise DahuaBackupError("Nie można odczytać konfiguracji kamer")
            config_bytes = extracted.read(limits.max_json_bytes + 1)
    except (tarfile.TarError, EOFError, OSError):
        raise DahuaBackupError("Uszkodzone archiwum tar") from None

    if len(config_bytes) > limits.max_json_bytes or len(config_bytes) != target.size:
        raise DahuaBackupError("Nieprawidłowy rozmiar konfiguracji JSON")
    return config_bytes


def _validate_tar_member(member: tarfile.TarInfo, limits: DahuaBackupLimits) -> None:
    name = member.name
    path_parts = name.split("/")
    if (
        not name
        or name.startswith("/")
        or "\\" in name
        or "\x00" in name
        or any(part in {"", ".", ".."} for part in path_parts)
    ):
        raise DahuaBackupError("Niebezpieczna ścieżka w archiwum")
    if not (member.isfile() or member.isdir()):
        raise DahuaBackupError("Niedozwolony typ wpisu w archiwum")
    if member.size < 0 or member.size > limits.max_member_bytes:
        raise DahuaBackupError("Plik w archiwum jest zbyt duży")


def _load_json_config(raw: bytes, limits: DahuaBackupLimits) -> dict[str, Any]:
    try:
        text = raw.decode("utf-8")
        parsed = json.loads(text, parse_constant=_reject_json_constant)
    except (UnicodeDecodeError, json.JSONDecodeError, RecursionError, ValueError):
        raise DahuaBackupError("Nieprawidłowa konfiguracja JSON") from None
    if not isinstance(parsed, dict):
        raise DahuaBackupError("Konfiguracja JSON musi być obiektem")
    _validate_json_complexity(parsed, limits)
    return parsed


def _reject_json_constant(value: str) -> None:
    raise ValueError(value)


def _validate_json_complexity(value: Any, limits: DahuaBackupLimits) -> None:
    stack: list[tuple[Any, int]] = [(value, 0)]
    nodes = 0
    while stack:
        current, depth = stack.pop()
        nodes += 1
        if nodes > limits.max_json_nodes or depth > limits.max_json_depth:
            raise DahuaBackupError("Konfiguracja JSON jest zbyt złożona")
        if isinstance(current, dict):
            if any(not isinstance(item, str) for item in current):
                raise DahuaBackupError("Nieprawidłowe klucze konfiguracji JSON")
            stack.extend((item, depth + 1) for item in current.values())
        elif isinstance(current, list):
            stack.extend((item, depth + 1) for item in current)


def _map_cameras(config: dict[str, Any], limits: DahuaBackupLimits) -> list[CameraCreate]:
    devices = config.get("RemoteDevice")
    channels = config.get("RemoteChannel")
    if not isinstance(devices, dict) or not isinstance(channels, list):
        raise DahuaBackupError("Brak tabel RemoteDevice lub RemoteChannel")
    if len(devices) > limits.max_cameras or len(channels) > limits.max_cameras:
        raise DahuaBackupError("Backup zawiera zbyt wiele kamer")

    _validate_device_identifiers(devices)
    cameras: list[CameraCreate] = []
    for position, channel_record in enumerate(channels, start=1):
        if not isinstance(channel_record, dict):
            raise DahuaBackupError("Nieprawidłowy rekord kanału")
        if not _enabled_value(channel_record.get("Enable")):
            continue

        device_id = channel_record.get("Device")
        if not isinstance(device_id, str) or device_id not in devices:
            raise DahuaBackupError("Kanał wskazuje nieistniejące urządzenie")
        device = devices[device_id]
        if not isinstance(device, dict):
            raise DahuaBackupError("Nieprawidłowy rekord urządzenia")
        if not _enabled_value(device.get("Enable")):
            raise DahuaBackupError("Aktywny kanał wskazuje wyłączone urządzenie")

        mapped_channel = _bounded_int(channel_record.get("Channel"), 0, 63)
        device_channel = _bounded_int(device.get("RemoteChannel"), 0, 63)
        if mapped_channel != device_channel:
            raise DahuaBackupError("Niespójne mapowanie kanału")
        cameras.append(_camera_from_device(device, position, mapped_channel + 1))

    if not cameras:
        raise DahuaBackupError("Backup nie zawiera aktywnych kamer")
    return cameras


def _validate_device_identifiers(devices: dict[str, Any]) -> None:
    for identifier in devices:
        if not 1 <= len(identifier) <= 256 or any(ord(character) < 32 for character in identifier):
            raise DahuaBackupError("Nieprawidłowy identyfikator urządzenia")


def _camera_from_device(device: dict[str, Any], position: int, channel: int) -> CameraCreate:
    protocol = device.get("ProtocolType")
    if not isinstance(protocol, str) or protocol.casefold() not in _SUPPORTED_PROTOCOLS:
        raise DahuaBackupError("Nieobsługiwany protokół kamery")

    host = _required_text(device.get("Address"), max_length=253)
    username = _required_text(device.get("UserName"), max_length=128)
    password = _required_text(device.get("Password"), max_length=256, strip=False)
    if _contains_control(username) or _contains_control(password):
        raise DahuaBackupError("Dane logowania zawierają znaki sterujące")

    raw_name = device.get("Name")
    if raw_name is not None and not isinstance(raw_name, str):
        raise DahuaBackupError("Nieprawidłowa nazwa kamery")
    name = (raw_name or "").strip() or f"Kamera {position}"
    name = name[:80]

    rtsp_port = _bounded_int(device.get("RtspPort"), 0, 65535)
    if rtsp_port == 0:
        rtsp_port = 554

    try:
        return CameraCreate(
            name=name,
            host=host,
            rtsp_port=rtsp_port,
            channel=channel,
            stream_profile=StreamProfile.sub,
            transport=Transport.tcp,
            username=username,
            password=SecretStr(password),
            enabled=True,
        )
    except (ValidationError, ValueError):
        # Suppress the original validation context because it can retain a
        # private address, username or password as the rejected input.
        raise DahuaBackupError("Nieprawidłowe dane kamery w backupie") from None


def _enabled_value(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    raise DahuaBackupError("Nieprawidłowa flaga aktywności")


def _bounded_int(value: Any, minimum: int, maximum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise DahuaBackupError("Nieprawidłowa wartość liczbowa")
    if not minimum <= value <= maximum:
        raise DahuaBackupError("Wartość liczbowa poza zakresem")
    return int(value)


def _required_text(value: Any, *, max_length: int, strip: bool = True) -> str:
    if not isinstance(value, str):
        raise DahuaBackupError("Brak wymaganego pola tekstowego")
    normalized = value.strip() if strip else value
    if not normalized or len(normalized) > max_length:
        raise DahuaBackupError("Nieprawidłowa długość pola tekstowego")
    return normalized


def _contains_control(value: str) -> bool:
    return any(ord(character) < 32 or ord(character) == 127 for character in value)
