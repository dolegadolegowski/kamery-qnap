from __future__ import annotations

import ipaddress
import json
import os
import re
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import urlsplit

from pydantic import AliasChoices, Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from .version import SERVICE_ID, VERSION

PORTAL_CONTROL_API_URL = "http://control-api:8000"
PORTAL_JWKS_URL = f"{PORTAL_CONTROL_API_URL}/.well-known/jwks.json"
PORTAL_NOTIFICATIONS_URL = (
    f"{PORTAL_CONTROL_API_URL}/internal/v1/services/{SERVICE_ID}/notifications"
)
PORTAL_TOKEN_ISSUER = "portal-control-api"  # noqa: S105 - issuer, not a secret
PORTAL_SERVICE_TOKEN_FILE = Path("/run/portal-secrets/notification_credential")
# Portal integration modes in which the Portal and every service share one
# origin: the frame is loaded from a relative `/services/<id>/` path, so the
# Portal's origin is always the frame's own origin.
SHARED_ORIGIN_INTEGRATION_MODES = frozenset({"trusted-lan", "disabled"})
INTEGRATION_MODE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")


class Settings(BaseSettings):
    """Deployment settings. Camera records are domain data, not app settings."""

    model_config = SettingsConfigDict(extra="ignore", case_sensitive=False, populate_by_name=True)

    @classmethod
    def settings_customise_sources(
        cls,
        settings_cls: type[BaseSettings],
        init_settings: Any,
        env_settings: Any,
        dotenv_settings: Any,
        file_secret_settings: Any,
    ) -> tuple[Any, ...]:
        # Keep normal programmatic overrides useful in tests and embedding.
        # get_settings() removes config-file keys shadowed by the environment,
        # so platform-injected environment values still win over file defaults.
        return init_settings, env_settings, file_secret_settings

    service_id: str = Field(default=SERVICE_ID, validation_alias="SERVICE_ID")
    app_version: str = Field(default=VERSION, validation_alias="APP_VERSION")
    platform_mode: Literal["standalone", "managed"] = Field(
        default="standalone", validation_alias="PLATFORM_MODE"
    )
    base_path: str = Field(default=f"/services/{SERVICE_ID}/", validation_alias="BASE_PATH")
    data_dir: Path = Field(default=Path("/data"), validation_alias="DATA_DIR")
    config_file: Path | None = Field(default=None, validation_alias="CONFIG_FILE")
    master_key_file: Path | None = Field(default=None, validation_alias="MASTER_KEY_FILE")
    bootstrap_backup_file: Path | None = Field(
        default=None, validation_alias="BOOTSTRAP_BACKUP_FILE"
    )
    settings_access_key_file: Path | None = Field(
        default=None, validation_alias="SETTINGS_ACCESS_KEY_FILE"
    )
    mediamtx_api_url: str = Field(
        default="http://mediamtx:9997", validation_alias="MEDIAMTX_API_URL"
    )
    mediamtx_hls_url: str = Field(
        default="http://mediamtx:8888", validation_alias="MEDIAMTX_HLS_URL"
    )
    media_request_timeout_seconds: float = Field(
        default=12.0, ge=1.0, le=60.0, validation_alias="MEDIA_REQUEST_TIMEOUT_SECONDS"
    )
    status_refresh_seconds: int = Field(
        default=15, ge=5, le=300, validation_alias="STATUS_REFRESH_SECONDS"
    )
    allow_public_camera_hosts: bool = Field(
        default=False, validation_alias="ALLOW_PUBLIC_CAMERA_HOSTS"
    )
    camera_allowed_networks: str = Field(
        default="10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7",
        validation_alias="CAMERA_ALLOWED_NETWORKS",
    )
    rtsp_relay_host: str | None = Field(default=None, validation_alias="RTSP_RELAY_HOST")
    rtsp_relay_port: int = Field(
        default=18554, ge=1024, le=65535, validation_alias="RTSP_RELAY_PORT"
    )
    jwt_issuer: str | None = Field(default=None, validation_alias="JWT_ISSUER")
    jwt_audience: str | None = Field(default=None, validation_alias="JWT_AUDIENCE")
    jwt_jwks_url: str | None = Field(default=None, validation_alias="JWT_JWKS_URL")
    platform_notifications_url: str | None = Field(
        default=None, validation_alias="PLATFORM_NOTIFICATIONS_URL"
    )
    service_token_file: Path | None = Field(default=None, validation_alias="SERVICE_TOKEN_FILE")
    # The operator-owned origin injected by the Portal docker-agent wins over the
    # legacy package/standalone variable, so the package never hard-codes it.
    platform_origin: str | None = Field(
        default=None,
        validation_alias=AliasChoices("PLATFORM_PORTAL_ORIGIN", "PLATFORM_ORIGIN"),
    )
    platform_integration_mode: str | None = Field(
        default=None, validation_alias="PLATFORM_INTEGRATION_MODE"
    )
    # TV mosaic (0.2.0). Every value has a code default: a Portal update never
    # merges new defaults into an existing config.json.
    tv_listen_port: int = Field(
        default=8081, ge=1024, le=65535, validation_alias="TV_LISTEN_PORT"
    )
    # Standalone QNAP image (0.3.0): host networking, so the web UI port must avoid
    # the NAS's own ports; TVs from the home LAN watch without pairing; only LAN
    # clients are served at all.
    main_listen_port: int = Field(
        default=8080, ge=1024, le=65535, validation_alias="MAIN_LISTEN_PORT"
    )
    tv_open_lan: bool = Field(default=False, validation_alias="TV_OPEN_LAN")
    lan_only: bool = Field(default=False, validation_alias="LAN_ONLY")
    # the interactive API docs (/api/docs) load Swagger UI from a public CDN into a
    # page with the panel's rights, so they are off unless asked for (development)
    api_docs: bool = Field(default=False, validation_alias="API_DOCS")
    forwarded_allow_ips: str = Field(default="*", validation_alias="FORWARDED_ALLOW_IPS")
    import_dir: Path | None = Field(default=None, validation_alias="IMPORT_DIR")
    # status file written by the QNAP self-updater (its volume, mounted read-only)
    updater_status_file: Path | None = Field(default=None, validation_alias="UPDATER_STATUS_FILE")
    # extra names (besides LAN IPs, single-label and .local/.lan/.home names) under
    # which the LAN_ONLY service may be addressed, comma separated
    allowed_hosts: str = Field(default="", validation_alias="ALLOWED_HOSTS")
    mosaic_preset: Literal["ultrafast", "superfast", "veryfast", "faster", "fast", "medium"] = (
        Field(default="veryfast", validation_alias="MOSAIC_PRESET")
    )
    domofon_hub_url: str = Field(
        default="http://host.docker.internal:8090", validation_alias="DOMOFON_HUB_URL"
    )
    mediamtx_rtsp_url: str = Field(
        default="rtsp://mediamtx:8554", validation_alias="MEDIAMTX_RTSP_URL"
    )
    mosaic_fps: int = Field(default=15, ge=5, le=30, validation_alias="MOSAIC_FPS")
    mosaic_bitrate_kbps: int = Field(
        default=4000, ge=500, le=20000, validation_alias="MOSAIC_BITRATE_KBPS"
    )
    mosaic_idle_seconds: int = Field(
        default=90, ge=15, le=3600, validation_alias="MOSAIC_IDLE_SECONDS"
    )
    mosaic_threads: int = Field(default=2, ge=1, le=8, validation_alias="MOSAIC_THREADS")
    # keep the TV mosaic encoding even with no TV watching: the TV picture then starts in about
    # a second instead of ~8 s (8 inputs to open + the first HLS segments); costs ~0.4 CPU core.
    # Only the default: the ECO/FAST switch in the panel (performance.py) overrides it
    mosaic_always_on: bool = Field(default=True, validation_alias="MOSAIC_ALWAYS_ON")
    # set by the QNAP image: its Domofon hub reads performance.json too, so the ECO/FAST switch
    # also covers the doorbell view (an external hub keeps its own setting)
    hub_follows_performance: bool = Field(
        default=False, validation_alias="HUB_FOLLOWS_PERFORMANCE"
    )
    ffmpeg_path: str = Field(default="/usr/bin/ffmpeg", validation_alias="FFMPEG_PATH")

    @field_validator("domofon_hub_url")
    @classmethod
    def validate_domofon_hub_url(cls, value: str) -> str:
        parts = urlsplit(value.strip())
        host = (parts.hostname or "").casefold()
        if (
            parts.scheme not in {"http", "https"}
            or not host
            or parts.username
            or parts.password
            or parts.query
            or parts.fragment
        ):
            raise ValueError("DOMOFON_HUB_URL must be a plain HTTP(S) URL")
        local_name = host == "localhost" or host.endswith(
            (".local", ".lan", ".home", ".internal")
        )
        if not local_name:
            try:
                address = ipaddress.ip_address(host)
            except ValueError:
                raise ValueError("DOMOFON_HUB_URL must use a local hostname") from None
            if not (address.is_private or address.is_loopback or address.is_link_local):
                raise ValueError("DOMOFON_HUB_URL must point to the local network")
        return value.strip().rstrip("/")

    @field_validator("mediamtx_rtsp_url")
    @classmethod
    def validate_mediamtx_rtsp_url(cls, value: str) -> str:
        if not value.startswith("rtsp://") or "@" in value:
            raise ValueError("MEDIAMTX_RTSP_URL must be an rtsp:// URL without credentials")
        return value.rstrip("/")

    @field_validator("base_path")
    @classmethod
    def validate_base_path(cls, value: str) -> str:
        if not value.startswith("/") or not value.endswith("/"):
            raise ValueError("BASE_PATH must start and end with '/'")
        if ".." in value or "//" in value:
            raise ValueError("BASE_PATH contains an unsafe segment")
        return value

    @field_validator(
        "config_file",
        "master_key_file",
        "bootstrap_backup_file",
        "settings_access_key_file",
        "service_token_file",
        "rtsp_relay_host",
        "platform_origin",
        "platform_integration_mode",
        "import_dir",
        "updater_status_file",
        mode="before",
    )
    @classmethod
    def empty_optional_path_is_none(cls, value: object) -> object:
        return None if value == "" else value

    @field_validator("platform_origin")
    @classmethod
    def normalize_platform_origin(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return value.strip().rstrip("/") or None

    @field_validator("platform_integration_mode")
    @classmethod
    def validate_integration_mode(cls, value: str | None) -> str | None:
        if value is None:
            return None
        candidate = value.strip().casefold()
        if not candidate:
            return None
        if not INTEGRATION_MODE_RE.fullmatch(candidate):
            raise ValueError("PLATFORM_INTEGRATION_MODE contains unsupported characters")
        return candidate

    @field_validator("camera_allowed_networks")
    @classmethod
    def validate_camera_networks(cls, value: str) -> str:
        import ipaddress

        entries = [item.strip() for item in value.split(",") if item.strip()]
        if not entries:
            raise ValueError("CAMERA_ALLOWED_NETWORKS cannot be empty")
        try:
            for entry in entries:
                ipaddress.ip_network(entry, strict=False)
        except ValueError as exc:
            raise ValueError("CAMERA_ALLOWED_NETWORKS contains invalid CIDR") from exc
        return ",".join(entries)

    @field_validator("rtsp_relay_host")
    @classmethod
    def validate_rtsp_relay_host(cls, value: str | None) -> str | None:
        if value is None:
            return None
        candidate = value.strip().strip("[]")
        if not candidate or len(candidate) > 253 or "://" in candidate or "@" in candidate:
            raise ValueError("RTSP_RELAY_HOST must be an IP address or hostname")
        try:
            address = ipaddress.ip_address(candidate)
        except ValueError:
            labels = candidate.rstrip(".").split(".")
            if any(
                not label
                or len(label) > 63
                or not re.fullmatch(
                    r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?", label
                )
                for label in labels
            ):
                raise ValueError("RTSP_RELAY_HOST contains an invalid hostname") from None
            if not candidate.casefold().endswith(
                (".local", ".lan", ".home", ".internal")
            ):
                raise ValueError("RTSP_RELAY_HOST must use a local hostname") from None
        else:
            if (
                address.is_unspecified
                or address.is_multicast
                or address.is_loopback
                or address.is_reserved
                or not (address.is_private or address.is_link_local)
            ):
                raise ValueError("RTSP_RELAY_HOST contains an unsafe address")
        return candidate

    @field_validator("mediamtx_api_url", "mediamtx_hls_url")
    @classmethod
    def validate_internal_url(cls, value: str) -> str:
        if not value.startswith(("http://", "https://")):
            raise ValueError("MediaMTX URL must use HTTP or HTTPS")
        return value.rstrip("/")

    @model_validator(mode="after")
    def validate_lan_modes(self) -> Settings:
        """TV_OPEN_LAN / LAN_ONLY trust the client address, so they need a client
        address nobody can forge (no proxy trusted for "*") and the standalone
        image; open TVs also need the LAN_ONLY guard (Host and cross-site checks)."""

        if self.tv_open_lan or self.lan_only:
            if self.platform_mode != "standalone":
                raise ValueError("TV_OPEN_LAN and LAN_ONLY are for the standalone image only")
            if "*" in self.forwarded_allow_ips:
                raise ValueError("TV_OPEN_LAN and LAN_ONLY need FORWARDED_ALLOW_IPS without '*'")
        if self.tv_open_lan and not self.lan_only:
            raise ValueError("TV_OPEN_LAN needs LAN_ONLY=true")
        return self

    @model_validator(mode="after")
    def validate_managed_auth(self) -> Settings:
        if self.platform_mode == "managed":
            missing = [
                name
                for name, value in (
                    ("JWT_ISSUER", self.jwt_issuer),
                    ("JWT_JWKS_URL", self.jwt_jwks_url),
                    ("PLATFORM_NOTIFICATIONS_URL", self.platform_notifications_url),
                    (
                        "PLATFORM_PORTAL_ORIGIN",
                        self.platform_origin or self.shares_portal_origin,
                    ),
                )
                if not value
            ]
            if missing:
                raise ValueError("Managed mode requires: " + ", ".join(missing))
            assert self.jwt_jwks_url
            assert self.platform_notifications_url
            if self.jwt_issuer != PORTAL_TOKEN_ISSUER:
                raise ValueError(f"JWT_ISSUER must be {PORTAL_TOKEN_ISSUER}")
            if self.audience != self.service_id:
                raise ValueError(f"JWT_AUDIENCE must be {self.service_id}")
            if self.jwt_jwks_url != PORTAL_JWKS_URL:
                raise ValueError(f"JWT_JWKS_URL must be {PORTAL_JWKS_URL}")
            if self.platform_notifications_url != PORTAL_NOTIFICATIONS_URL:
                raise ValueError(
                    f"PLATFORM_NOTIFICATIONS_URL must be {PORTAL_NOTIFICATIONS_URL}"
                )
            if self.service_token_file != PORTAL_SERVICE_TOKEN_FILE:
                raise ValueError(
                    "SERVICE_TOKEN_FILE must use the Portal-injected credential"
                )
            if self.platform_origin is not None:
                self._validate_platform_origin(self.platform_origin)
        return self

    @staticmethod
    def _validate_platform_origin(value: str) -> None:
        origin = urlsplit(value)
        try:
            origin_port = origin.port
        except ValueError as exc:
            raise ValueError("PLATFORM_PORTAL_ORIGIN contains an invalid port") from exc
        http_host_is_local = False
        if origin.hostname:
            try:
                address = ipaddress.ip_address(origin.hostname)
                http_host_is_local = (
                    address.is_private or address.is_loopback or address.is_link_local
                )
            except ValueError:
                hostname = origin.hostname.casefold()
                http_host_is_local = hostname == "localhost" or hostname.endswith(
                    ".localhost"
                )
        if (
            origin.scheme not in {"http", "https"}
            or not origin.hostname
            or origin.username
            or origin.password
            or origin.path
            or origin.query
            or origin.fragment
            or (origin_port is not None and not 1 <= origin_port <= 65535)
            or (origin.scheme == "http" and not http_host_is_local)
        ):
            raise ValueError(
                "PLATFORM_PORTAL_ORIGIN must be an exact HTTPS or private-network "
                "HTTP origin"
            )

    @property
    def shares_portal_origin(self) -> bool:
        """True when the Portal serves this UI from its own origin."""

        return self.platform_integration_mode in SHARED_ORIGIN_INTEGRATION_MODES

    @property
    def audience(self) -> str:
        return self.jwt_audience or self.service_id

    @property
    def camera_store_path(self) -> Path:
        return self.data_dir / "cameras.enc.json"

    @property
    def fallback_master_key_path(self) -> Path:
        return self.data_dir / "master.key"

    @property
    def layout_path(self) -> Path:
        return self.data_dir / "layout.json"

    @property
    def performance_path(self) -> Path:
        return self.data_dir / "performance.json"

    @property
    def tv_devices_path(self) -> Path:
        return self.data_dir / "tv-devices.json"

    @property
    def hub_store_path(self) -> Path:
        return self.data_dir / "hub.enc.json"


def _read_config_file() -> dict[str, object]:
    raw_path = os.getenv("CONFIG_FILE")
    if not raw_path:
        return {}
    path = Path(raw_path)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"Cannot read valid CONFIG_FILE: {exc}") from exc
    if not isinstance(data, dict):
        raise RuntimeError("CONFIG_FILE must contain a JSON object")
    # Environment names are aliases; lowercase JSON names are field names.
    return data


def _drop_environment_overrides(data: dict[str, object]) -> dict[str, object]:
    """Treat CONFIG_FILE as defaults while preserving explicit Settings kwargs."""

    configured = dict(data)
    environment_keys = {name.casefold() for name in os.environ}
    for field_name, field in Settings.model_fields.items():
        alias = field.validation_alias
        candidates = {field_name.casefold()}
        if isinstance(alias, str):
            candidates.add(alias.casefold())
        elif isinstance(alias, AliasChoices):
            candidates.update(
                choice.casefold() for choice in alias.choices if isinstance(choice, str)
            )
        if candidates.isdisjoint(environment_keys):
            continue
        for configured_key in tuple(configured):
            if configured_key.casefold() in candidates:
                configured.pop(configured_key)
    return configured


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    config = cast(Any, _drop_environment_overrides(_read_config_file()))
    return Settings(**config)
