from __future__ import annotations

from datetime import UTC, datetime, timedelta

import jwt
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

from backend.app import auth
from backend.app.auth import UserContext, current_user, settings_write_guard
from backend.app.main import app
from backend.app.settings import (
    PORTAL_JWKS_URL,
    PORTAL_NOTIFICATIONS_URL,
    PORTAL_SERVICE_TOKEN_FILE,
    PORTAL_TOKEN_ISSUER,
    Settings,
    get_settings,
)


def user_context() -> UserContext:
    return UserContext(
        subject="test-user",
        permissions=frozenset({"imou-camera-viewer.manage"}),
        roles=frozenset(),
    )


def managed_settings(tmp_path) -> Settings:
    return Settings(
        data_dir=tmp_path,
        platform_mode="managed",
        jwt_issuer=PORTAL_TOKEN_ISSUER,
        jwt_audience="imou-camera-viewer",
        jwt_jwks_url=PORTAL_JWKS_URL,
        platform_notifications_url=PORTAL_NOTIFICATIONS_URL,
        service_token_file=PORTAL_SERVICE_TOKEN_FILE,
        platform_origin="https://portal.example",
    )


def request_with_token(token: str, *, cookie: bool = False) -> Request:
    if cookie:
        headers = [(b"cookie", f"imou_platform_session={token}".encode())]
    else:
        headers = [(b"authorization", f"Bearer {token}".encode())]
    return Request({"type": "http", "method": "GET", "path": "/", "headers": headers})


class FakeSigningKey:
    def __init__(self, key):
        self.key = key


class FakeJwksClient:
    def __init__(self, key):
        self.key = key

    def get_signing_key_from_jwt(self, _token: str) -> FakeSigningKey:
        return FakeSigningKey(self.key)


@pytest.fixture
def rsa_keys():
    from cryptography.hazmat.primitives.asymmetric import rsa

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return private_key, private_key.public_key()


def token_claims(settings: Settings) -> dict[str, object]:
    return {
        "iss": settings.jwt_issuer,
        "aud": settings.audience,
        "sub": "portal-user",
        "exp": datetime.now(UTC) + timedelta(minutes=5),
        "roles": ["viewer"],
        "permissions": ["imou-camera-viewer.read"],
    }


@pytest.mark.asyncio
async def test_managed_write_uses_jwt_permission_without_local_key(tmp_path):
    settings = Settings(
        data_dir=tmp_path,
        platform_mode="managed",
        jwt_issuer=PORTAL_TOKEN_ISSUER,
        jwt_audience="imou-camera-viewer",
        jwt_jwks_url=PORTAL_JWKS_URL,
        platform_notifications_url=PORTAL_NOTIFICATIONS_URL,
        service_token_file=PORTAL_SERVICE_TOKEN_FILE,
        platform_origin="https://portal.example",
        settings_access_key_file=tmp_path / "missing-key",
    )
    user = user_context()
    assert await settings_write_guard(settings, user, None) is user


@pytest.mark.asyncio
async def test_standalone_write_rejects_wrong_local_key(tmp_path):
    key_file = tmp_path / "settings-key"
    key_file.write_text("expected-key\n", encoding="utf-8")
    settings = Settings(data_dir=tmp_path, settings_access_key_file=key_file)
    with pytest.raises(HTTPException) as error:
        await settings_write_guard(settings, user_context(), "wrong-key")
    assert error.value.status_code == 403


@pytest.mark.asyncio
async def test_standalone_empty_key_file_fails_closed(tmp_path):
    key_file = tmp_path / "settings-key"
    key_file.write_text("\n", encoding="utf-8")
    settings = Settings(data_dir=tmp_path, settings_access_key_file=key_file)
    with pytest.raises(HTTPException) as error:
        await settings_write_guard(settings, user_context(), None)
    assert error.value.status_code == 503


@pytest.mark.asyncio
@pytest.mark.parametrize("cookie", [False, True])
async def test_managed_jwt_accepts_valid_header_or_session_cookie(
    tmp_path, monkeypatch, rsa_keys, cookie
):
    private_key, public_key = rsa_keys
    settings = managed_settings(tmp_path)
    token = jwt.encode(token_claims(settings), private_key, algorithm="RS256")
    monkeypatch.setattr(auth, "_jwks_client", lambda _url: FakeJwksClient(public_key))

    user = await current_user(request_with_token(token, cookie=cookie), settings)
    assert user.subject == "portal-user"
    assert user.roles == frozenset({"viewer"})
    assert user.permissions == frozenset({"imou-camera-viewer.read"})


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid_part", ["issuer", "audience", "expiry", "roles"])
async def test_managed_jwt_rejects_invalid_registered_and_role_claims(
    tmp_path, monkeypatch, rsa_keys, invalid_part
):
    private_key, public_key = rsa_keys
    settings = managed_settings(tmp_path)
    claims = token_claims(settings)
    if invalid_part == "issuer":
        claims["iss"] = "https://attacker.invalid"
    elif invalid_part == "audience":
        claims["aud"] = "service:other"
    elif invalid_part == "expiry":
        claims["exp"] = datetime.now(UTC) - timedelta(minutes=1)
    else:
        claims.pop("roles")
    token = jwt.encode(claims, private_key, algorithm="RS256")
    monkeypatch.setattr(auth, "_jwks_client", lambda _url: FakeJwksClient(public_key))

    with pytest.raises(HTTPException) as error:
        await current_user(request_with_token(token), settings)
    assert error.value.status_code == 401


@pytest.mark.asyncio
async def test_managed_jwt_rejects_an_algorithm_that_does_not_fit_the_key(
    tmp_path, monkeypatch, rsa_keys
):
    from cryptography.hazmat.primitives.asymmetric import ec

    _private_key, public_key = rsa_keys
    settings = managed_settings(tmp_path)
    ec_key = ec.generate_private_key(ec.SECP256R1())
    token = jwt.encode(token_claims(settings), ec_key, algorithm="ES256")
    monkeypatch.setattr(auth, "_jwks_client", lambda _url: FakeJwksClient(public_key))

    with pytest.raises(HTTPException) as error:
        await current_user(request_with_token(token), settings)
    assert error.value.status_code == 401


async def test_managed_jwt_rejects_bad_signature(tmp_path, monkeypatch, rsa_keys):
    from cryptography.hazmat.primitives.asymmetric import rsa

    private_key, public_key = rsa_keys
    attacker_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    settings = managed_settings(tmp_path)
    token = jwt.encode(token_claims(settings), attacker_key, algorithm="RS256")
    monkeypatch.setattr(auth, "_jwks_client", lambda _url: FakeJwksClient(public_key))

    with pytest.raises(HTTPException) as error:
        await current_user(request_with_token(token), settings)
    assert error.value.status_code == 401


def test_session_exchange_sets_hardened_http_only_cookie(tmp_path):
    settings = managed_settings(tmp_path)
    app.dependency_overrides[get_settings] = lambda: settings
    app.dependency_overrides[current_user] = user_context
    try:
        with TestClient(app) as client:
            response = client.post(
                "/api/session", headers={"Authorization": "Bearer transient-token"}
            )
        assert response.status_code == 204
        cookie = response.headers["set-cookie"].lower()
        assert "imou_platform_session=" in cookie
        assert "httponly" in cookie
        assert "secure" in cookie
        assert "samesite=none" in cookie
    finally:
        app.dependency_overrides.clear()


def test_session_exchange_supports_same_origin_private_http_portal(tmp_path):
    settings = managed_settings(tmp_path).model_copy(
        update={"platform_origin": "http://192.168.77.224:8080"}
    )
    app.dependency_overrides[get_settings] = lambda: settings
    app.dependency_overrides[current_user] = user_context
    try:
        with TestClient(app) as client:
            response = client.post(
                "/api/session", headers={"Authorization": "Bearer transient-token"}
            )
        assert response.status_code == 204
        cookie = response.headers["set-cookie"].lower()
        assert "httponly" in cookie
        assert "secure" not in cookie
        assert "samesite=lax" in cookie
    finally:
        app.dependency_overrides.clear()


def test_managed_hls_route_rejects_missing_token_before_stream_lookup(tmp_path):
    settings = managed_settings(tmp_path)
    app.dependency_overrides[get_settings] = lambda: settings
    try:
        with TestClient(app) as client:
            response = client.get("/streams/cam_unknown/index.m3u8")
        assert response.status_code == 401
    finally:
        app.dependency_overrides.clear()


def test_api_docs_are_off_unless_asked_for(monkeypatch):
    # Swagger UI comes from a public CDN and would run with the panel's rights
    assert app.docs_url is None
    assert app.openapi_url is None
    with TestClient(app) as client:
        assert client.get("/api/docs").status_code == 404
        assert client.get("/api/openapi.json").status_code == 404
    monkeypatch.setenv("API_DOCS", "true")
    assert Settings().api_docs is True
