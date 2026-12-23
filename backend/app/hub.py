"""Link to the Domofon hub, which opens the wicket.

The hub keeps the only Hik-Connect session; this service is one of its API
clients ("Kamery Imou", kind automation, scopes view+control). It pairs by
itself: it asks the hub for a pairing code and waits until an administrator
approves it (`node src/cli.js pair approve <kod> --scopes view,control`). The
token is stored Fernet-encrypted in /data/hub.enc.json and never leaves this
service. Before a token is sent, the hub is verified (/healthz, /api/info).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx

from .crypto import CredentialCipher, SecretStoreError
from .fileio import read_json_object, write_json_atomic

logger = logging.getLogger(__name__)

PAIR_NAME = "Kamery Imou"
POLL_STATE_S = 5.0
POLL_PAIR_S = 2.0
RETRY_S = (5.0, 10.0, 30.0, 60.0)
DOOR_TIMEOUT_S = 15.0


@dataclass(slots=True)
class DoorInfo:
    available: bool = False
    busy: bool = False
    reason: str | None = "hub-unpaired"
    label: str = "Otwórz furtkę"

    def public(self) -> dict[str, Any]:
        return {"available": self.available, "busy": self.busy, "reason": self.reason}


@dataclass(slots=True)
class DoorResult:
    status: int
    body: dict[str, Any]
    retry_after: str | None = None


class HubLink:
    def __init__(
        self,
        base_url: str,
        store_path: Path,
        cipher: CredentialCipher,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        on_change: Callable[[], None] | None = None,
        sleep: Callable[[float], Any] = asyncio.sleep,
    ):
        self.base_url = base_url.rstrip("/")
        self.store_path = store_path
        self._cipher = cipher
        self._client = httpx.AsyncClient(
            base_url=self.base_url,
            timeout=httpx.Timeout(10.0),
            transport=transport,
            headers={"Accept": "application/json", "User-Agent": "imou-camera-viewer"},
        )
        self._on_change = on_change or (lambda: None)
        self._sleep = sleep
        self.state = "unpaired"  # unpaired | pairing | paired | unreachable | auth-failed
        self.code: str | None = None
        self.client_id: str | None = None
        self.door = DoorInfo()
        self.mosaic: dict[str, Any] | None = None  # the hub's own mosaic: {running, mode}
        self._token: str | None = None
        self._request_id: str | None = None
        self._pair_started = 0.0
        self._failures = 0
        self._task: asyncio.Task[None] | None = None
        self._door_lock = asyncio.Lock()
        self._load_token()

    # -- storage -------------------------------------------------------------
    def _load_token(self) -> None:
        raw = read_json_object(self.store_path)
        if not raw or not isinstance(raw.get("tokenEncrypted"), str):
            return
        try:
            self._token = self._cipher.decrypt(raw["tokenEncrypted"])
        except SecretStoreError:
            logger.warning("hub_token_unreadable", extra={"event": "hub.token"})
            return
        self.client_id = raw.get("clientId") if isinstance(raw.get("clientId"), str) else None
        self.state = "paired"

    def _store_token(self, token: str | None, client_id: str | None) -> None:
        self._token = token
        self.client_id = client_id
        if token is None:
            with contextlib.suppress(FileNotFoundError):
                self.store_path.unlink()
            return
        write_json_atomic(
            self.store_path,
            {
                "formatVersion": 1,
                "clientId": client_id,
                "tokenEncrypted": self._cipher.encrypt(token),
            },
        )

    # -- public ----------------------------------------------------------------
    def public(self) -> dict[str, Any]:
        return {
            "url": self.base_url,
            "state": self.state,
            "code": self.code if self.state == "pairing" else None,
            "clientId": self.client_id,
            "door": self.door.public(),
        }

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name="domofon-hub-link")

    async def close(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        await self._client.aclose()

    def _set(self, state: str, door: DoorInfo | None = None) -> None:
        changed = state != self.state
        if state != "paired":
            self.mosaic = None
        self.state = state
        if door is not None:
            changed = changed or door != self.door
            self.door = door
        if changed:
            self._on_change()

    # -- loop ----------------------------------------------------------------------
    async def _run(self) -> None:
        while True:
            try:
                delay = await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - keep the link alive whatever happens
                logger.exception("hub_link_error", extra={"event": "hub.error"})
                delay = RETRY_S[-1]
            await self._sleep(delay)

    async def _verified(self) -> bool:
        try:
            health = await self._client.get("/healthz")
            info = await self._client.get("/api/info")
            ok = health.status_code == 200 and health.json().get("ok") is True
            meta = info.json() if info.status_code == 200 else {}
            return bool(ok and meta.get("service") == "domofon" and meta.get("api") == 1)
        except (httpx.HTTPError, ValueError, AttributeError):
            return False

    def _retry_delay(self) -> float:
        delay = RETRY_S[min(self._failures, len(RETRY_S) - 1)]
        self._failures += 1
        return delay

    async def tick(self) -> float:
        """One step of the link; returns the delay before the next one (public for tests)."""

        if self._token is None:
            return await self._pair_step()
        try:
            response = await self._client.get(
                "/api/state", headers={"X-Domofon-Token": self._token}
            )
        except httpx.HTTPError:
            self._set("unreachable", DoorInfo(reason="hub-unreachable"))
            return self._retry_delay()
        if response.status_code == 401:
            if await self._verified():
                logger.warning("hub_token_rejected", extra={"event": "hub.auth"})
                self._store_token(None, None)
                self._set("auth-failed", DoorInfo(reason="hub-auth"))
                return RETRY_S[0]
            self._set("unreachable", DoorInfo(reason="hub-unreachable"))
            return self._retry_delay()
        if response.status_code != 200:
            self._set("unreachable", DoorInfo(reason="hub-unreachable"))
            return self._retry_delay()
        try:
            state = response.json()
        except ValueError:
            state = {}
        door = state.get("door") or {}
        mosaic = state.get("mosaic")
        self.mosaic = (
            {"running": mosaic.get("running") is True, "mode": mosaic.get("mode")}
            if isinstance(mosaic, dict)
            else None
        )
        self._failures = 0
        self._set("paired", door_info(door))
        return POLL_STATE_S

    async def _pair_step(self) -> float:
        if self._request_id is None:
            if not await self._verified():
                self._set("unreachable", DoorInfo(reason="hub-unreachable"))
                return self._retry_delay()
            try:
                response = await self._client.post(
                    "/api/pair/request", json={"name": PAIR_NAME, "kind": "automation"}
                )
                payload = response.json()
            except (httpx.HTTPError, ValueError):
                self._set("unreachable", DoorInfo(reason="hub-unreachable"))
                return self._retry_delay()
            if response.status_code == 429:
                retry = response.headers.get("Retry-After", "10")
                return max(10.0, float(retry) if retry.isdigit() else 10.0)
            if response.status_code != 200 or not isinstance(payload.get("requestId"), str):
                self._set("unpaired", DoorInfo(reason="hub-unpaired"))
                return self._retry_delay()
            self._failures = 0
            self._request_id = payload["requestId"]
            self.code = str(payload.get("code", ""))
            self._pair_started = time.monotonic()
            logger.info(
                f"Domofon: czekam na zatwierdzenie kodu {self.code}",
                extra={"event": "hub.pairing", "code": self.code},
            )
            self._set("pairing", DoorInfo(reason="hub-unpaired"))
            return POLL_PAIR_S
        try:
            response = await self._client.get(f"/api/pair/status/{self._request_id}")
            payload = response.json()
        except (httpx.HTTPError, ValueError):
            return self._retry_delay()
        state = payload.get("state") if response.status_code == 200 else "expired"
        if state == "approved" and isinstance(payload.get("token"), str):
            self._request_id = None
            self.code = None
            client_id = payload.get("clientId")
            self._store_token(payload["token"], client_id if isinstance(client_id, str) else None)
            logger.info("hub_paired", extra={"event": "hub.paired", "clientId": self.client_id})
            self._set("paired", DoorInfo(reason=None))
            return 0.1
        if state == "pending":
            return POLL_PAIR_S
        # rejected / expired / unknown: ask again later (hub: 1 request per 10 s)
        self._request_id = None
        self.code = None
        self._set("unpaired", DoorInfo(reason="hub-unpaired"))
        return 10.0

    # -- door ----------------------------------------------------------------------
    async def open_door(self) -> DoorResult:
        """POST /api/door/open once (never retried: an unlock is not idempotent)."""

        if self._token is None:
            return DoorResult(503, {"ok": False, "error": "hub-unpaired", "code": "HUB_UNPAIRED"})
        async with self._door_lock:
            try:
                response = await self._client.post(
                    "/api/door/open",
                    headers={"X-Domofon-Token": self._token},
                    timeout=DOOR_TIMEOUT_S,
                )
            except httpx.HTTPError:
                return DoorResult(
                    502, {"ok": False, "error": "hub-unreachable", "code": "HUB_UNREACHABLE"}
                )
        if response.status_code in (401, 403):
            return DoorResult(502, {"ok": False, "error": "hub-auth", "code": "HUB_AUTH"})
        try:
            body = response.json()
        except ValueError:
            body = {}
        if not isinstance(body, dict):
            body = {}
        if response.status_code not in (200, 404, 409, 429, 502):
            body = {"ok": False, "error": body.get("error") or "hub-error", "code": "HUB_ERROR"}
            return DoorResult(502, body)
        return DoorResult(response.status_code, body, response.headers.get("Retry-After"))


def door_info(door: dict[str, Any]) -> DoorInfo:
    """Door availability for the TV from the hub's state.door."""

    available = door.get("available")
    if not isinstance(available, bool):  # hubs before 1.3.0
        available = door.get("type") not in (None, "none", "unknown")
    reason: str | None = None
    if not available:
        if door.get("enabled") is False:
            reason = "disabled"
        else:
            reason = "not-configured"
    label = door.get("label") if isinstance(door.get("label"), str) and door.get("label") else None
    return DoorInfo(
        available=available,
        busy=door.get("busy") is True,
        reason=reason,
        label=label or "Otwórz furtkę",
    )
