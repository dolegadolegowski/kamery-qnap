"""Paired TV devices (the Android TV app) and their pairing requests.

A TV asks for pairing and shows a 6-digit code; an administrator approves the
code in Settings → Telewizory. The TV then collects its token once. Only the
SHA-256 of a token is stored (/data/tv-devices.json, 0600). Pending requests
live in memory: the requestId (secret) is what the TV polls with.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import secrets
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

from .fileio import read_json_object, write_json_atomic

PAIR_TTL_S = 300.0
MAX_PENDING = 5
MIN_REQUEST_INTERVAL_S = 3.0
LAST_SEEN_WRITE_S = 300.0
NAME_MAX = 40


class PairingError(Exception):
    def __init__(self, error: str, status: int, retry_after: int | None = None):
        super().__init__(error)
        self.error = error
        self.status = status
        self.retry_after = retry_after


@dataclass(slots=True)
class PendingPair:
    request_id: str
    code: str
    name: str
    created: float
    created_at: str
    state: str = "pending"  # pending | approved | rejected
    token: str | None = None
    device_id: str | None = None
    decided: float | None = None


@dataclass(slots=True)
class TvDevice:
    id: str
    name: str
    token_hash: str
    created_at: str
    last_seen_at: str | None = None
    _last_written: float = field(default=0.0, repr=False)

    def public(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "createdAt": self.created_at,
            "lastSeenAt": self.last_seen_at,
        }


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _now_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def clean_name(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    name = " ".join(value.split())
    if not 1 <= len(name) <= NAME_MAX:
        return None
    if any(ord(char) < 32 or 0x7F <= ord(char) < 0xA0 for char in name):
        return None
    return name


class TvDeviceRegistry:
    FORMAT_VERSION = 1

    def __init__(self, path: Path, clock: Callable[[], float] = time.monotonic):
        self.path = path
        self._clock = clock
        self._lock = asyncio.Lock()
        self._pending: dict[str, PendingPair] = {}
        self._last_request = -MIN_REQUEST_INTERVAL_S
        self._devices: dict[str, TvDevice] = {}
        self._load()

    # -- persistence ------------------------------------------------------------
    def _load(self) -> None:
        raw = read_json_object(self.path)
        if raw is None or raw.get("formatVersion") != self.FORMAT_VERSION:
            return
        for item in raw.get("devices", []):
            if not isinstance(item, dict):
                continue
            try:
                device = TvDevice(
                    id=str(item["id"]),
                    name=str(item["name"]),
                    token_hash=str(item["tokenHash"]),
                    created_at=str(item["createdAt"]),
                    last_seen_at=item.get("lastSeenAt"),
                )
            except KeyError:
                continue
            self._devices[device.id] = device

    def _save(self) -> None:
        write_json_atomic(
            self.path,
            {
                "formatVersion": self.FORMAT_VERSION,
                "devices": [
                    {
                        "id": device.id,
                        "name": device.name,
                        "tokenHash": device.token_hash,
                        "createdAt": device.created_at,
                        "lastSeenAt": device.last_seen_at,
                    }
                    for device in self._devices.values()
                ],
            },
        )

    # -- pairing (TV side) -----------------------------------------------------
    def _expire(self) -> None:
        now = self._clock()
        for request_id, pending in list(self._pending.items()):
            if pending.state == "pending" and now - pending.created > PAIR_TTL_S:
                del self._pending[request_id]
            elif pending.decided is not None and now - pending.decided > PAIR_TTL_S:
                # an approved token nobody collected, or a rejection nobody read
                del self._pending[request_id]

    async def request(self, name: object) -> PendingPair:
        cleaned = clean_name(name)
        if cleaned is None:
            raise PairingError("bad-name", 400)
        async with self._lock:
            self._expire()
            now = self._clock()
            wait = MIN_REQUEST_INTERVAL_S - (now - self._last_request)
            if wait > 0:
                raise PairingError("too-fast", 429, max(1, int(wait + 0.999)))
            if sum(1 for item in self._pending.values() if item.state == "pending") >= MAX_PENDING:
                raise PairingError("too-many-pending", 429, 30)
            used = {item.code for item in self._pending.values()}
            code = f"{secrets.randbelow(1_000_000):06d}"
            while code in used:
                code = f"{secrets.randbelow(1_000_000):06d}"
            pending = PendingPair(
                request_id=secrets.token_hex(16),
                code=code,
                name=cleaned,
                created=now,
                created_at=_now_iso(),
            )
            self._pending[pending.request_id] = pending
            self._last_request = now
            return pending

    async def status(self, request_id: str) -> dict[str, Any] | None:
        async with self._lock:
            self._expire()
            pending = self._pending.get(request_id)
            if pending is None:
                return None
            if pending.state == "approved":
                del self._pending[request_id]  # the token is delivered exactly once
                return {"state": "approved", "token": pending.token, "deviceId": pending.device_id}
            if pending.state == "rejected":
                del self._pending[request_id]
                return {"state": "rejected"}
            return {"state": "pending"}

    # -- pairing (admin side) ------------------------------------------------
    def _find_pending(self, code: str) -> PendingPair | None:
        self._expire()
        for pending in self._pending.values():
            if pending.state == "pending" and hmac.compare_digest(pending.code, code):
                return pending
        return None

    async def approve(self, code: str) -> TvDevice | None:
        async with self._lock:
            pending = self._find_pending(code)
            if pending is None:
                return None
            token = secrets.token_urlsafe(32)
            device = TvDevice(
                id=uuid4().hex[:12],
                name=pending.name,
                token_hash=_hash(token),
                created_at=_now_iso(),
            )
            self._devices[device.id] = device
            self._save()
            pending.state = "approved"
            pending.token = token
            pending.device_id = device.id
            pending.decided = self._clock()
            return device

    async def reject(self, code: str) -> bool:
        async with self._lock:
            pending = self._find_pending(code)
            if pending is None:
                return False
            pending.state = "rejected"
            pending.decided = self._clock()
            return True

    async def remove(self, device_id: str) -> bool:
        async with self._lock:
            if self._devices.pop(device_id, None) is None:
                return False
            self._save()
            return True

    async def listing(self) -> dict[str, Any]:
        async with self._lock:
            self._expire()
            now = self._clock()
            return {
                "devices": [device.public() for device in self._devices.values()],
                "pending": [
                    {
                        "code": item.code,
                        "name": item.name,
                        "createdAt": item.created_at,
                        "expiresInSec": max(0, int(PAIR_TTL_S - (now - item.created))),
                    }
                    for item in self._pending.values()
                    if item.state == "pending"
                ],
            }

    # -- authentication ----------------------------------------------------------
    async def authenticate(self, token: str | None) -> TvDevice | None:
        if not token or len(token) > 200:
            return None
        digest = _hash(token)
        async with self._lock:
            match: TvDevice | None = None
            for device in self._devices.values():
                if hmac.compare_digest(device.token_hash, digest):
                    match = device
            if match is None:
                return None
            now = self._clock()
            match.last_seen_at = _now_iso()
            if now - match._last_written > LAST_SEEN_WRITE_S:
                match._last_written = now
                self._save()
            return match
