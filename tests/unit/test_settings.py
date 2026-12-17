from __future__ import annotations

import pytest
from pydantic import ValidationError

from backend.app.settings import (
    PORTAL_JWKS_URL,
    PORTAL_NOTIFICATIONS_URL,
    PORTAL_SERVICE_TOKEN_FILE,
    PORTAL_TOKEN_ISSUER,
    Settings,
    get_settings,
)


def test_default_contract_values(tmp_path):
    settings = Settings(data_dir=tmp_path)
    assert settings.service_id == "imou-camera-viewer"
    assert settings.app_version == "0.4.0"
    assert settings.audience == "imou-camera-viewer"
    assert settings.camera_store_path == tmp_path / "cameras.enc.json"


@pytest.mark.parametrize("base_path", ["services/app/", "/services/app", "/bad//path/"])
def test_rejects_invalid_base_path(base_path):
    with pytest.raises(ValidationError):
        Settings(base_path=base_path)


def test_managed_mode_requires_jwt_configuration():
    with pytest.raises(ValidationError):
        Settings(platform_mode="managed")


def test_valid_managed_security_endpoints_are_accepted(tmp_path):
    settings = Settings(
        data_dir=tmp_path,
        platform_mode="managed",
        jwt_issuer=PORTAL_TOKEN_ISSUER,
        jwt_audience="imou-camera-viewer",
        jwt_jwks_url=PORTAL_JWKS_URL,
        platform_notifications_url=PORTAL_NOTIFICATIONS_URL,
        service_token_file=PORTAL_SERVICE_TOKEN_FILE,
        platform_origin="http://192.168.77.224:8080",
    )
    assert settings.platform_mode == "managed"


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("jwt_jwks_url", "http://portal.example/jwks.json"),
        ("platform_notifications_url", "http://portal.example/notifications"),
        ("platform_origin", "https://portal.example/path"),
        ("platform_origin", "https://user@portal.example"),
        ("platform_origin", "http://public.example"),
    ],
)
def test_managed_mode_rejects_insecure_platform_endpoints(tmp_path, field, value):
    values = {
        "data_dir": tmp_path,
        "platform_mode": "managed",
        "jwt_issuer": PORTAL_TOKEN_ISSUER,
        "jwt_audience": "imou-camera-viewer",
        "jwt_jwks_url": PORTAL_JWKS_URL,
        "platform_notifications_url": PORTAL_NOTIFICATIONS_URL,
        "service_token_file": PORTAL_SERVICE_TOKEN_FILE,
        "platform_origin": "https://portal.example",
        field: value,
    }
    with pytest.raises(ValidationError):
        Settings(**values)


MANAGED_CONTRACT = {
    "platform_mode": "managed",
    "jwt_issuer": PORTAL_TOKEN_ISSUER,
    "jwt_audience": "imou-camera-viewer",
    "jwt_jwks_url": PORTAL_JWKS_URL,
    "platform_notifications_url": PORTAL_NOTIFICATIONS_URL,
    "service_token_file": PORTAL_SERVICE_TOKEN_FILE,
}


def test_managed_mode_reads_portal_injected_origin(tmp_path, monkeypatch):
    monkeypatch.setenv("PLATFORM_PORTAL_ORIGIN", "http://192.168.77.140:8080/")
    monkeypatch.setenv("PLATFORM_INTEGRATION_MODE", "trusted-lan")
    monkeypatch.delenv("PLATFORM_ORIGIN", raising=False)
    settings = Settings(data_dir=tmp_path, **MANAGED_CONTRACT)
    assert settings.platform_origin == "http://192.168.77.140:8080"
    assert settings.platform_integration_mode == "trusted-lan"
    assert settings.shares_portal_origin is True


def test_portal_injected_origin_wins_over_legacy_package_origin(tmp_path, monkeypatch):
    monkeypatch.setenv("PLATFORM_ORIGIN", "http://192.168.77.224:8080")
    monkeypatch.setenv("PLATFORM_PORTAL_ORIGIN", "http://192.168.77.140:8080")
    settings = Settings(data_dir=tmp_path, **MANAGED_CONTRACT)
    assert settings.platform_origin == "http://192.168.77.140:8080"


def test_legacy_origin_remains_supported(tmp_path, monkeypatch):
    monkeypatch.delenv("PLATFORM_PORTAL_ORIGIN", raising=False)
    monkeypatch.setenv("PLATFORM_ORIGIN", "https://portal.example")
    settings = Settings(data_dir=tmp_path, **MANAGED_CONTRACT)
    assert settings.platform_origin == "https://portal.example"


@pytest.mark.parametrize("mode", ["trusted-lan", "disabled"])
def test_shared_origin_modes_do_not_require_an_explicit_origin(tmp_path, monkeypatch, mode):
    monkeypatch.delenv("PLATFORM_PORTAL_ORIGIN", raising=False)
    monkeypatch.delenv("PLATFORM_ORIGIN", raising=False)
    settings = Settings(
        data_dir=tmp_path, platform_integration_mode=mode, **MANAGED_CONTRACT
    )
    assert settings.platform_origin is None
    assert settings.shares_portal_origin is True


@pytest.mark.parametrize("mode", [None, "", "isolated"])
def test_isolated_or_unknown_mode_requires_an_explicit_origin(tmp_path, monkeypatch, mode):
    monkeypatch.delenv("PLATFORM_PORTAL_ORIGIN", raising=False)
    monkeypatch.delenv("PLATFORM_ORIGIN", raising=False)
    with pytest.raises(ValidationError):
        Settings(data_dir=tmp_path, platform_integration_mode=mode, **MANAGED_CONTRACT)


def test_isolated_mode_accepts_dot_localhost_http_origin(tmp_path):
    settings = Settings(
        data_dir=tmp_path,
        platform_integration_mode="isolated",
        platform_origin="http://portal.localhost:8080",
        **MANAGED_CONTRACT,
    )
    assert settings.shares_portal_origin is False


def test_integration_mode_rejects_unsafe_values(tmp_path):
    with pytest.raises(ValidationError):
        Settings(data_dir=tmp_path, platform_integration_mode="trusted lan<script>")


def test_config_file_cannot_shadow_injected_portal_origin(tmp_path, monkeypatch):
    config_file = tmp_path / "service.json"
    config_file.write_text('{"platform_origin":"http://10.0.0.9:8080"}', encoding="utf-8")
    monkeypatch.setenv("CONFIG_FILE", str(config_file))
    monkeypatch.setenv("PLATFORM_PORTAL_ORIGIN", "http://192.168.77.140:8080")
    get_settings.cache_clear()
    try:
        assert get_settings().platform_origin == "http://192.168.77.140:8080"
    finally:
        get_settings.cache_clear()


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("jwt_issuer", "https://portal.example"),
        ("jwt_audience", "service:imou-camera-viewer"),
        ("service_token_file", "/run/secrets/service_token"),
    ],
)
def test_managed_mode_rejects_cross_platform_identity(tmp_path, field, value):
    values = {
        "data_dir": tmp_path,
        "platform_mode": "managed",
        "jwt_issuer": PORTAL_TOKEN_ISSUER,
        "jwt_audience": "imou-camera-viewer",
        "jwt_jwks_url": PORTAL_JWKS_URL,
        "platform_notifications_url": PORTAL_NOTIFICATIONS_URL,
        "service_token_file": PORTAL_SERVICE_TOKEN_FILE,
        "platform_origin": "https://portal.example",
        field: value,
    }
    with pytest.raises(ValidationError):
        Settings(**values)


def test_environment_overrides_config_file_defaults(tmp_path, monkeypatch):
    config_file = tmp_path / "service.json"
    config_file.write_text(
        '{"base_path":"/from-file/","status_refresh_seconds":30}', encoding="utf-8"
    )
    monkeypatch.setenv("CONFIG_FILE", str(config_file))
    monkeypatch.setenv("BASE_PATH", "/from-environment/")
    get_settings.cache_clear()
    try:
        settings = get_settings()
        assert settings.base_path == "/from-environment/"
        assert settings.status_refresh_seconds == 30
    finally:
        get_settings.cache_clear()


def test_optional_rtsp_relay_is_validated(tmp_path):
    settings = Settings(
        data_dir=tmp_path,
        rtsp_relay_host="host.docker.internal",
        rtsp_relay_port=18554,
    )
    assert settings.rtsp_relay_host == "host.docker.internal"
    assert settings.rtsp_relay_port == 18554


@pytest.mark.parametrize(
    "host",
    [
        "rtsp://relay.internal",
        "user@relay.internal",
        "127.0.0.1",
        "relay/home",
        "relay.example.com",
        "8.8.8.8",
    ],
)
def test_unsafe_rtsp_relay_host_is_rejected(tmp_path, host):
    with pytest.raises(ValidationError):
        Settings(data_dir=tmp_path, rtsp_relay_host=host)
