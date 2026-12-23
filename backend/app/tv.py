"""TV mosaic service (0.2.0): layout, mosaic, paired TVs and the wicket button.

Two routers:
- `tv_router` (/tv/...) is served only on the TV listener (TV_LISTEN_PORT, via
  the TV gateway) and authenticates TVs with the X-Imou-Device-Token header;
- `portal_router` (/api/layout, /api/tv/..., /api/hub) is served on the Portal
  route with the normal Portal permissions.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from collections.abc import AsyncIterator
from typing import Any, cast

from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from .auth import require_permission, settings_write_guard
from .hub import HubLink
from .layout import BUTTON_SLOT, SLOT_COUNT, LayoutError, LayoutStore, ResolvedLayout
from .media import MediaGateway
from .middleware import is_lan_address
from .models import CameraRecord, CameraStatus
from .mosaic import COLS, HEIGHT, MOSAIC_PATH, ROWS, WIDTH, MosaicInput, MosaicManager
from .performance import CpuMeter, Mode, PerformanceStore
from .settings import get_settings
from .store import CameraStore
from .streams import proxy_stream
from .tv_devices import PairingError, TvDevice, TvDeviceRegistry

logger = logging.getLogger(__name__)

DEVICE_HEADER = "X-Imou-Device-Token"
SSE_PING_S = 15.0
READY_CACHE_S = 2.0


class ChangeBus:
    """Wakes SSE streams when something the TV shows has changed."""

    def __init__(self) -> None:
        self.generation = 0
        self._event = asyncio.Event()

    def notify(self) -> None:
        self.generation += 1
        self._event.set()
        self._event = asyncio.Event()

    async def wait(self, generation: int, max_wait: float) -> int:
        if generation != self.generation:
            return self.generation
        event = self._event
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(event.wait(), timeout=max_wait)
        return self.generation


class TvService:
    def __init__(
        self,
        *,
        store: CameraStore,
        media: MediaGateway,
        layout: LayoutStore,
        devices: TvDeviceRegistry,
        hub: HubLink,
        mosaic: MosaicManager,
        bus: ChangeBus,
        version: str,
        performance: PerformanceStore,
        cpu: CpuMeter | None = None,
    ):
        self.store = store
        self.media = media
        self.layout = layout
        self.devices = devices
        self.hub = hub
        self.mosaic = mosaic
        self.bus = bus
        self.version = version
        self.performance = performance
        self.cpu = cpu or CpuMeter()
        self._online: frozenset[str] = frozenset()
        self._ready = False
        self._ready_at = 0.0

    async def current_layout(self) -> tuple[list[CameraRecord], ResolvedLayout]:
        cameras = [camera for camera in await self.store.list() if camera.enabled]
        return cameras, await self.layout.get(cameras)

    def _online_ids(self, cameras: list[CameraRecord]) -> frozenset[str]:
        return frozenset(
            str(camera.id)
            for camera in cameras
            if self.media.cached_status(camera).status == CameraStatus.online
        )

    async def mosaic_inputs(self) -> list[MosaicInput]:
        cameras, resolved = await self.current_layout()
        online = self._online_ids(cameras)
        self._online = online
        return [
            MosaicInput(
                camera.media_path
                if camera is not None and slot != BUTTON_SLOT and str(camera.id) in online
                else None
            )
            for slot, camera in enumerate(resolved.slots)
        ]

    async def cameras_changed(self) -> None:
        """Called by the status monitor after every refresh round."""

        cameras = [camera for camera in await self.store.list() if camera.enabled]
        online = self._online_ids(cameras)
        if online != self._online:
            self._online = online
            self.mosaic.request_restart()
            self.bus.notify()

    def layout_changed(self) -> None:
        self.mosaic.request_restart()
        self.bus.notify()

    def set_performance(self, mode: Mode) -> None:
        self.performance.choose(mode)
        self.mosaic.set_always_on(mode == "fast")
        self.bus.notify()

    def performance_payload(self) -> dict[str, Any]:
        self.cpu.sample()
        return {
            "mode": self.performance.mode,
            "source": self.performance.source,
            "mosaicRunning": self.mosaic.running,
            # the doorbell mosaic of the Domofon hub; None when the hub does not say
            "hubMosaic": self.hub.mosaic,
            "hubFollows": get_settings().hub_follows_performance,
            "cpu": self.cpu.public(),
        }

    async def mosaic_ready(self) -> bool:
        now = time.monotonic()
        if now - self._ready_at >= READY_CACHE_S:
            self._ready_at = now
            ready = self.mosaic.running and await self.media.path_ready(MOSAIC_PATH)
            if ready != self._ready:
                self._ready = ready
                self.bus.notify()
        return self._ready and self.mosaic.running

    async def tv_state(self) -> dict[str, Any]:
        cameras, resolved = await self.current_layout()
        cells: list[dict[str, Any]] = []
        for slot, camera in enumerate(resolved.slots):
            if slot == BUTTON_SLOT:
                cells.append({"slot": slot, "cameraId": None, "name": None, "status": "button"})
            elif camera is None:
                cells.append({"slot": slot, "cameraId": None, "name": None, "status": "empty"})
            else:
                online = self.media.cached_status(camera).status == CameraStatus.online
                cells.append(
                    {
                        "slot": slot,
                        "cameraId": str(camera.id),
                        "name": camera.name,
                        "status": "online" if online else "offline",
                    }
                )
        door = self.hub.door
        return {
            "version": self.version,
            "now": int(time.time() * 1000),
            "layoutRevision": resolved.revision,
            "mosaic": {
                "width": WIDTH,
                "height": HEIGHT,
                "cols": COLS,
                "rows": ROWS,
                "buttonSlot": BUTTON_SLOT,
                "hls": f"/tv/streams/{MOSAIC_PATH}/index.m3u8",
                "running": self.mosaic.running,
                "ready": await self.mosaic_ready(),
            },
            "cells": cells,
            "door": {
                "label": door.label,
                "available": door.available,
                "busy": door.busy,
                "reason": door.reason,
            },
        }


def _service(request: Request) -> TvService:
    return cast(TvService, request.app.state.tv_service)


def _open_lan(request: Request) -> bool:
    """TV_OPEN_LAN (QNAP image): a TV from the home network needs no pairing."""

    host = request.client.host if request.client else None
    return get_settings().tv_open_lan and is_lan_address(host)


async def tv_device(
    request: Request,
    token: str | None = Header(default=None, alias=DEVICE_HEADER),
) -> TvDevice:
    if _open_lan(request):
        host = request.client.host if request.client else "?"
        return TvDevice(
            id=f"lan-{host}",
            name=f"Telewizor {host}",
            token_hash="",
            created_at="",
        )
    device = await _service(request).devices.authenticate(token)
    if device is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "unauthorized")
    return device


def _layout_payload(resolved: ResolvedLayout) -> dict[str, Any]:
    return {
        "revision": resolved.revision,
        "slots": [
            {
                "slot": slot,
                "cameraId": str(camera.id) if camera is not None else None,
                "name": camera.name if camera is not None else None,
                "reserved": slot == BUTTON_SLOT,
            }
            for slot, camera in enumerate(resolved.slots)
        ],
    }


# =============================================================================== TV
tv_router = APIRouter(prefix="/tv")


class PairRequestBody(BaseModel):
    name: str = Field(default="", max_length=200)


@tv_router.get("/api/info")
async def tv_info(request: Request) -> dict[str, Any]:
    return {
        "service": "imou-camera-viewer",
        "api": 1,
        "version": _service(request).version,
        "open": _open_lan(request),
    }


@tv_router.post("/api/pair/request")
async def tv_pair_request(body: PairRequestBody, request: Request) -> JSONResponse:
    try:
        pending = await _service(request).devices.request(body.name)
    except PairingError as exc:
        headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after else None
        return JSONResponse({"error": exc.error}, status_code=exc.status, headers=headers)
    logger.info(
        f"Telewizor „{pending.name}” prosi o sparowanie, kod {pending.code}",
        extra={"event": "tv.pair.request", "code": pending.code},
    )
    return JSONResponse(
        {"requestId": pending.request_id, "code": pending.code, "expiresInSec": 300}
    )


@tv_router.get("/api/pair/status/{request_id}")
async def tv_pair_status(request_id: str, request: Request) -> JSONResponse:
    result = await _service(request).devices.status(request_id[:64])
    if result is None:
        return JSONResponse({"error": "not-found"}, status_code=404)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@tv_router.get("/api/state")
async def tv_state(request: Request, _device: TvDevice = Depends(tv_device)) -> JSONResponse:
    service = _service(request)
    service.mosaic.touch()
    return JSONResponse(await service.tv_state(), headers={"Cache-Control": "no-store"})


@tv_router.get("/api/events")
async def tv_events(request: Request, _device: TvDevice = Depends(tv_device)) -> StreamingResponse:
    service = _service(request)

    async def stream() -> AsyncIterator[bytes]:
        generation = -1
        last_sent = ""
        while not await request.is_disconnected():
            service.mosaic.touch()
            state = await service.tv_state()
            comparable = json.dumps(
                {key: value for key, value in state.items() if key != "now"}, sort_keys=True
            )
            if comparable != last_sent:
                last_sent = comparable
                payload = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
                yield f"event: state\ndata: {payload}\n\n".encode()
            else:
                yield b": ping\n\n"
            generation = await service.bus.wait(generation, SSE_PING_S)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@tv_router.post("/api/door/open")
async def tv_door_open(request: Request, device: TvDevice = Depends(tv_device)) -> JSONResponse:
    service = _service(request)
    result = await service.hub.open_door()
    logger.info(
        f"Furtka: polecenie otwarcia z telewizora „{device.name}” → HTTP {result.status}"
        f" {result.body.get('code') or ('OK' if result.body.get('ok') else '')}",
        extra={"event": "tv.door.open", "status": result.status, "deviceId": device.id},
    )
    headers = {"Retry-After": result.retry_after} if result.retry_after else None
    return JSONResponse(result.body, status_code=result.status, headers=headers)


@tv_router.get("/streams/{stream_path:path}")
async def tv_stream(
    stream_path: str, request: Request, _device: TvDevice = Depends(tv_device)
) -> StreamingResponse:
    if stream_path.split("/", 1)[0] != MOSAIC_PATH:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nie znaleziono strumienia")
    service = _service(request)
    service.mosaic.touch()
    return await proxy_stream(service.media, stream_path, request)


# ============================================================================ Portal
portal_router = APIRouter()


class LayoutBody(BaseModel):
    slots: list[str | None] = Field(min_length=SLOT_COUNT, max_length=SLOT_COUNT)


class CodeBody(BaseModel):
    code: str = Field(min_length=6, max_length=6, pattern=r"^\d{6}$")


@portal_router.get("/api/layout", dependencies=[Depends(require_permission("read"))])
async def get_layout(request: Request) -> dict[str, Any]:
    _, resolved = await _service(request).current_layout()
    return _layout_payload(resolved)


@portal_router.put("/api/layout", dependencies=[Depends(settings_write_guard)])
async def put_layout(body: LayoutBody, request: Request) -> dict[str, Any]:
    service = _service(request)
    cameras, _ = await service.current_layout()
    try:
        resolved = await service.layout.put(body.slots, cameras)
    except LayoutError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc
    service.layout_changed()
    logger.info("tv_layout_saved", extra={"event": "layout.saved", "revision": resolved.revision})
    return _layout_payload(resolved)


@portal_router.delete("/api/layout", dependencies=[Depends(settings_write_guard)])
async def reset_layout(request: Request) -> dict[str, Any]:
    service = _service(request)
    cameras, _ = await service.current_layout()
    resolved = await service.layout.reset(cameras)
    service.layout_changed()
    return _layout_payload(resolved)


class PerformanceBody(BaseModel):
    mode: Mode


@portal_router.get("/api/performance", dependencies=[Depends(require_permission("read"))])
async def get_performance(request: Request) -> dict[str, Any]:
    return _service(request).performance_payload()


@portal_router.put("/api/performance", dependencies=[Depends(settings_write_guard)])
async def put_performance(body: PerformanceBody, request: Request) -> dict[str, Any]:
    service = _service(request)
    try:
        service.set_performance(body.mode)
    except OSError as exc:
        raise HTTPException(
            status.HTTP_507_INSUFFICIENT_STORAGE, "Nie można zapisać trybu pracy (brak miejsca?)"
        ) from exc
    logger.info(
        f"Tryb pracy: {body.mode.upper()}",
        extra={"event": "performance.changed", "mode": body.mode},
    )
    return service.performance_payload()


@portal_router.get("/api/tv/devices", dependencies=[Depends(require_permission("read"))])
async def list_tv_devices(request: Request) -> dict[str, Any]:
    return await _service(request).devices.listing()


@portal_router.post("/api/tv/pair/approve", dependencies=[Depends(settings_write_guard)])
async def approve_tv(body: CodeBody, request: Request) -> dict[str, Any]:
    device = await _service(request).devices.approve(body.code)
    if device is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nie ma oczekującej prośby z tym kodem")
    logger.info(
        f"Sparowano telewizor „{device.name}”",
        extra={"event": "tv.pair.approved", "deviceId": device.id},
    )
    return {"ok": True, "deviceId": device.id}


@portal_router.post("/api/tv/pair/reject", dependencies=[Depends(settings_write_guard)])
async def reject_tv(body: CodeBody, request: Request) -> dict[str, Any]:
    if not await _service(request).devices.reject(body.code):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nie ma oczekującej prośby z tym kodem")
    return {"ok": True}


@portal_router.delete(
    "/api/tv/devices/{device_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(settings_write_guard)],
)
async def remove_tv(device_id: str, request: Request) -> Response:
    if not await _service(request).devices.remove(device_id[:64]):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nie znaleziono telewizora")
    _service(request).bus.notify()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@portal_router.get("/api/hub", dependencies=[Depends(require_permission("read"))])
async def hub_status(request: Request) -> dict[str, Any]:
    service = _service(request)
    payload = service.hub.public()
    payload["mosaic"] = {"running": service.mosaic.running, "lastError": service.mosaic.last_error}
    return payload
