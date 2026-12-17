from __future__ import annotations

import hmac
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

import jwt
from fastapi import Depends, Header, HTTPException, Request, status
from jwt import PyJWKClient
from starlette.concurrency import run_in_threadpool

from .settings import Settings, get_settings


@dataclass(slots=True)
class UserContext:
    subject: str
    permissions: frozenset[str]
    roles: frozenset[str]


@lru_cache(maxsize=4)
def _jwks_client(url: str) -> PyJWKClient:
    return PyJWKClient(url, cache_keys=True, lifespan=300)


def _extract_permissions(claims: dict[str, object]) -> frozenset[str]:
    values: set[str] = set()
    raw = claims.get("permissions", [])
    if not isinstance(raw, list) or any(not isinstance(item, str) for item in raw):
        raise ValueError("Malformed permissions claim")
    values.update(raw)
    scope = claims.get("scope")
    if scope is not None and not isinstance(scope, str):
        raise ValueError("Malformed scope claim")
    if scope:
        values.update(scope.split())
    return frozenset(values)


def _extract_roles(claims: dict[str, object]) -> frozenset[str]:
    raw = claims.get("roles")
    if (
        not isinstance(raw, list)
        or not raw
        or any(not isinstance(item, str) or not item.strip() for item in raw)
    ):
        raise ValueError("Malformed roles claim")
    return frozenset(raw)


async def current_user(
    request: Request,
    settings: Settings = Depends(get_settings),
) -> UserContext:
    if settings.platform_mode == "standalone":
        prefix = settings.service_id
        return UserContext(
            subject="standalone",
            permissions=frozenset(
                {
                    f"{prefix}.read",
                    f"{prefix}.execute",
                    f"{prefix}.manage",
                    f"{prefix}.admin",
                }
            ),
            roles=frozenset({"standalone"}),
        )
    authorization = request.headers.get("Authorization", "")
    if authorization.startswith("Bearer "):
        token = authorization[7:].strip()
    else:
        token = request.cookies.get("imou_platform_session", "")
    if not token:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Brak tokenu platformy")
    try:
        assert settings.jwt_jwks_url and settings.jwt_issuer
        client = _jwks_client(settings.jwt_jwks_url)
        signing_key = await run_in_threadpool(client.get_signing_key_from_jwt, token)
        key = signing_key.key
        claims = jwt.decode(
            token,
            key,
            algorithms=["RS256", "ES256", "EdDSA"],
            issuer=settings.jwt_issuer,
            audience=settings.audience,
            options={"require": ["exp", "iss", "aud", "sub", "roles"]},
        )
        permissions = _extract_permissions(claims)
        roles = _extract_roles(claims)
    # TypeError: the token's alg names another key type than the JWKS key of its kid
    except (jwt.PyJWTError, AssertionError, ValueError, TypeError) as exc:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Nieprawidłowy token") from exc
    return UserContext(
        subject=str(claims["sub"]),
        permissions=permissions,
        roles=roles,
    )


def require_permission(suffix: str) -> Any:
    async def dependency(
        user: UserContext = Depends(current_user),
        settings: Settings = Depends(get_settings),
    ) -> UserContext:
        permission = f"{settings.service_id}.{suffix}"
        is_admin = f"{settings.service_id}.admin" in user.permissions
        if permission not in user.permissions and not is_admin:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Brak wymaganego uprawnienia")
        return user

    return dependency


def _read_optional_key(path: Path | None) -> str | None:
    if path is None:
        return None
    try:
        value = path.read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Brak klucza ustawień") from exc
    if not value:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Klucz ustawień jest pusty",
        )
    return value


async def settings_write_guard(
    settings: Settings = Depends(get_settings),
    user: UserContext = Depends(require_permission("manage")),
    supplied_key: str | None = Header(default=None, alias="X-Settings-Key"),
) -> UserContext:
    if settings.platform_mode == "managed":
        return user
    expected = _read_optional_key(settings.settings_access_key_file)
    if expected is not None and not hmac.compare_digest(expected, supplied_key or ""):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Nieprawidłowy klucz ustawień")
    return user
