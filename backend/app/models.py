from __future__ import annotations

import re
import string
from datetime import UTC, datetime
from enum import StrEnum
from typing import Annotated
from uuid import UUID, uuid4

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SecretStr,
    StringConstraints,
    field_validator,
    model_validator,
)
from pydantic.alias_generators import to_camel

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]
Username = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]


class CamelModel(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        extra="forbid",
    )


class StreamProfile(StrEnum):
    main = "main"
    sub = "sub"

    @property
    def subtype(self) -> int:
        return 0 if self == StreamProfile.main else 1


class Transport(StrEnum):
    automatic = "automatic"
    tcp = "tcp"
    udp = "udp"


class CameraStatus(StrEnum):
    online = "online"
    offline = "offline"
    connecting = "connecting"
    disabled = "disabled"
    unavailable = "unavailable"


def validate_host(value: str) -> str:
    value = value.strip()
    if not value or len(value) > 253:
        raise ValueError("Nieprawidłowy host kamery")
    if any(char in value for char in ("/", "@", "?", "#", "\\")):
        raise ValueError("Host nie może zawierać schematu, ścieżki ani danych logowania")
    if not re.fullmatch(r"[A-Za-z0-9._:-]+", value):
        raise ValueError("Host zawiera niedozwolone znaki")
    return value


def validate_rtsp_path(value: str) -> str:
    value = value.strip()
    if not value.startswith("/"):
        raise ValueError("Ścieżka RTSP musi zaczynać się od '/'")
    if any(char in value for char in ("\r", "\n", "@")) or "://" in value:
        raise ValueError("Nieprawidłowa ścieżka RTSP")
    if len(value) > 512:
        raise ValueError("Ścieżka RTSP jest zbyt długa")
    try:
        parsed_fields = list(string.Formatter().parse(value))
    except ValueError as exc:
        raise ValueError("Nieprawidłowe znaczniki ścieżki RTSP") from exc
    fields: set[str] = set()
    for _, field_name, format_spec, conversion in parsed_fields:
        if field_name is None:
            continue
        if format_spec or conversion:
            raise ValueError("Znaczniki ścieżki RTSP nie obsługują formatowania")
        fields.add(field_name)
    if not fields.issubset({"channel", "subtype"}):
        raise ValueError("Ścieżka RTSP zawiera nieobsługiwany znacznik")
    return value


def validate_password(value: SecretStr) -> SecretStr:
    secret = value.get_secret_value()
    if not secret:
        raise ValueError("Hasło nie może być puste")
    if len(secret) > 256:
        raise ValueError("Hasło jest zbyt długie")
    return value


class CameraCreate(CamelModel):
    name: Name
    location: Annotated[str, StringConstraints(strip_whitespace=True, max_length=120)] = ""
    host: str
    rtsp_port: int = Field(default=554, ge=1, le=65535)
    channel: int = Field(default=1, ge=1, le=64)
    stream_profile: StreamProfile = StreamProfile.sub
    rtsp_path: str = "/cam/realmonitor?channel={channel}&subtype={subtype}"
    transport: Transport = Transport.tcp
    username: Username
    password: SecretStr
    enabled: bool = True

    _host = field_validator("host")(validate_host)
    _path = field_validator("rtsp_path")(validate_rtsp_path)
    _password = field_validator("password")(validate_password)


class CameraUpdate(CamelModel):
    name: Name | None = None
    location: Annotated[str, StringConstraints(strip_whitespace=True, max_length=120)] | None = None
    host: str | None = None
    rtsp_port: int | None = Field(default=None, ge=1, le=65535)
    channel: int | None = Field(default=None, ge=1, le=64)
    stream_profile: StreamProfile | None = None
    rtsp_path: str | None = None
    transport: Transport | None = None
    username: Username | None = None
    password: SecretStr | None = None
    enabled: bool | None = None

    _host = field_validator("host")(
        lambda value: validate_host(value) if value is not None else value
    )
    _path = field_validator("rtsp_path")(
        lambda value: validate_rtsp_path(value) if value is not None else value
    )
    _password = field_validator("password")(
        lambda value: validate_password(value) if value is not None else value
    )

    @model_validator(mode="after")
    def require_change(self) -> CameraUpdate:
        if not self.model_fields_set:
            raise ValueError("Brak pól do zmiany")
        null_fields = [
            field_name
            for field_name in self.model_fields_set
            if getattr(self, field_name) is None
        ]
        if null_fields:
            raise ValueError("Pola aktualizacji nie mogą mieć wartości null")
        return self


class RecorderCreate(CamelModel):
    location: Annotated[str, StringConstraints(strip_whitespace=True, max_length=120)] = ""
    host: str
    rtsp_port: int = Field(default=554, ge=1, le=65535)
    username: Username
    password: SecretStr
    channel_count: int = Field(default=8, ge=1, le=64)
    first_channel: int = Field(default=1, ge=1, le=64)
    stream_profile: StreamProfile = StreamProfile.sub
    name_prefix: Name = "Kamera"
    transport: Transport = Transport.tcp
    replace_existing_channels: bool = False
    replace_all_existing: bool = False

    _host = field_validator("host")(validate_host)
    _password = field_validator("password")(validate_password)

    @model_validator(mode="after")
    def channel_range_is_valid(self) -> RecorderCreate:
        if self.first_channel + self.channel_count - 1 > 64:
            raise ValueError("Zakres kanałów nie może przekraczać 64")
        return self


class CameraRecord(BaseModel):
    """Decrypted in-memory record. Serialized by CameraStore with encrypted fields."""

    id: UUID = Field(default_factory=uuid4)
    name: str
    location: str = ""
    host: str
    rtsp_port: int
    channel: int
    stream_profile: StreamProfile
    rtsp_path: str
    transport: Transport
    username: str
    password: str
    enabled: bool = True
    created_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(UTC))

    @property
    def media_path(self) -> str:
        return f"cam_{self.id.hex}"


class CameraResponse(CamelModel):
    id: UUID
    name: str
    location: str
    host: str
    rtsp_port: int
    channel: int
    stream_profile: StreamProfile
    transport: Transport
    enabled: bool
    password_configured: bool = True
    status: CameraStatus = CameraStatus.connecting
    status_message: str | None = None
    last_seen_at: datetime | None = None
    stream_url: str
    slot: int | None = None


class RecorderCreateResponse(CamelModel):
    created: list[CameraResponse]
    count: int


class RuntimeConfig(CamelModel):
    service_id: str
    version: str
    base_path: str
    api_base_path: str
    platform_mode: str
    locale: str = "pl"
    permissions: list[str]
    platform_origin: str | None = None
    integration_mode: str | None = None
