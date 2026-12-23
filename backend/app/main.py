from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response

from .api import router
from .crypto import CredentialCipher
from .data_import import import_data_bundle
from .hub import HubLink
from .layout import LayoutStore
from .logging_config import configure_logging
from .media import MediaGateway
from .middleware import (
    BasePathMiddleware,
    LanOnlyMiddleware,
    RequestContextMiddleware,
    TvPortMiddleware,
)
from .models import CameraStatus
from .mosaic import MOSAIC_PATH, MosaicManager
from .notifications import NotificationClient
from .performance import PerformanceStore
from .settings import get_settings
from .store import CameraStore
from .tv import ChangeBus, TvService, portal_router, tv_router
from .tv_devices import TvDeviceRegistry

configure_logging()
logger = logging.getLogger(__name__)
settings = get_settings()


async def _bootstrap_backup(app: FastAPI) -> None:
    backup_path = settings.bootstrap_backup_file
    if backup_path is None or not backup_path.exists():
        return
    store: CameraStore = app.state.camera_store
    if await store.list():
        return
    maximum = 2 * 1024 * 1024
    content = backup_path.read_bytes()
    if not content:
        return
    if len(content) > maximum:
        raise RuntimeError("BOOTSTRAP_BACKUP_FILE ma nieprawidłowy rozmiar")
    from .dahua_backup import parse_dahua_backup

    imported = parse_dahua_backup(content)
    for camera in imported:
        from .network import validate_camera_destination

        await validate_camera_destination(camera.host, settings)
    records = await store.add_many(imported)
    await app.state.media_gateway.sync_all(records)
    logger.info(
        "camera_backup_bootstrapped",
        extra={"event": "camera.bootstrap", "cameraCount": len(records)},
    )


async def _status_monitor(app: FastAPI) -> None:
    previous: dict[str, CameraStatus] = {}
    while True:
        await asyncio.sleep(settings.status_refresh_seconds)
        cameras = await app.state.camera_store.list()
        for camera in cameras:
            runtime = await app.state.media_gateway.refresh_status(camera)
            old = previous.get(str(camera.id))
            previous[str(camera.id)] = runtime.status
            if old == CameraStatus.online and runtime.status == CameraStatus.offline:
                app.state.notifications.send(
                    severity="warning",
                    category="camera",
                    title="Kamera offline",
                    message=f"Kamera „{camera.name}” przestała odpowiadać.",
                    deduplication_key=f"camera-{camera.id}-offline",
                    action_path=settings.base_path,
                )
            elif old == CameraStatus.offline and runtime.status == CameraStatus.online:
                app.state.notifications.send(
                    severity="success",
                    category="camera",
                    title="Kamera ponownie online",
                    message=f"Kamera „{camera.name}” ponownie odpowiada.",
                    deduplication_key=f"camera-{camera.id}-recovered",
                    action_path=settings.base_path,
                )
        tv_service = getattr(app.state, "tv_service", None)
        if tv_service is not None:
            tv_service.cpu.sample()
            await tv_service.cameras_changed()


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    # before the cipher: an imported installation brings its own encryption key
    import_data_bundle(settings.data_dir, settings.import_dir)
    cipher = CredentialCipher(settings)
    app.state.camera_store = CameraStore(settings, cipher)
    app.state.media_gateway = MediaGateway(settings)
    app.state.notifications = NotificationClient(settings)
    await app.state.media_gateway.sync_all(await app.state.camera_store.list())
    await _bootstrap_backup(app)
    await app.state.media_gateway.ensure_publisher_path(MOSAIC_PATH)
    bus = ChangeBus()
    app.state.layout_store = LayoutStore(settings.layout_path)
    hub = HubLink(settings.domofon_hub_url, settings.hub_store_path, cipher, on_change=bus.notify)
    service_box: list[TvService] = []
    performance = PerformanceStore(
        settings.performance_path, default_fast=settings.mosaic_always_on
    )
    try:
        performance.load()
    except OSError:
        # a full disk: the mode still applies here, only the hub does not hear about it
        logger.warning("performance_mode_not_saved", extra={"event": "performance.write_failed"})

    async def mosaic_inputs() -> list:  # type: ignore[type-arg]
        return await service_box[0].mosaic_inputs()

    mosaic = MosaicManager(
        ffmpeg=settings.ffmpeg_path,
        rtsp_base=settings.mediamtx_rtsp_url,
        fps=settings.mosaic_fps,
        bitrate_kbps=settings.mosaic_bitrate_kbps,
        threads=settings.mosaic_threads,
        idle_seconds=settings.mosaic_idle_seconds,
        always_on=performance.mode == "fast",
        preset=settings.mosaic_preset,
        inputs=mosaic_inputs,
    )
    app.state.tv_service = TvService(
        store=app.state.camera_store,
        media=app.state.media_gateway,
        layout=app.state.layout_store,
        devices=TvDeviceRegistry(settings.tv_devices_path),
        hub=hub,
        mosaic=mosaic,
        bus=bus,
        version=settings.app_version,
        performance=performance,
    )
    service_box.append(app.state.tv_service)
    hub.start()
    mosaic.start()
    monitor = asyncio.create_task(_status_monitor(app))
    try:
        yield
    finally:
        monitor.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await monitor
        await mosaic.close()
        await hub.close()
        await app.state.notifications.close()
        await app.state.media_gateway.close()


# Swagger UI comes from a public CDN and would run with the panel's rights: off by default
api_docs = settings.platform_mode == "standalone" and settings.api_docs
app = FastAPI(
    title="Podgląd kamer Imou",
    version=settings.app_version,
    docs_url="/api/docs" if api_docs else None,
    redoc_url=None,
    openapi_url="/api/openapi.json" if api_docs else None,
    lifespan=lifespan,
)
app.add_middleware(RequestContextMiddleware)
app.add_middleware(BasePathMiddleware, base_path=settings.base_path)
# outermost: decides on the raw path before BASE_PATH is stripped
app.add_middleware(
    TvPortMiddleware, tv_port=settings.tv_listen_port, base_path=settings.base_path
)
if settings.lan_only:
    # outermost of all: a client from outside the home network gets nothing
    app.add_middleware(
        LanOnlyMiddleware,
        allowed_hosts=frozenset(
            item.strip() for item in settings.allowed_hosts.split(",") if item.strip()
        ),
    )
app.include_router(tv_router)
app.include_router(portal_router)
app.include_router(router)


@app.exception_handler(RequestValidationError)
async def safe_request_validation_error(
    _request: Request, error: RequestValidationError
) -> JSONResponse:
    """Return useful field locations without reflecting submitted secrets."""

    public_errors = [
        {
            "type": item.get("type", "value_error"),
            "loc": item.get("loc", ()),
            "msg": item.get("msg", "Nieprawidłowa wartość"),
        }
        for item in error.errors()
    ]
    return JSONResponse(
        {
            "detail": "Nieprawidłowe dane żądania",
            "errors": public_errors,
        },
        status_code=422,
    )


FRONTEND_DIR = Path(__file__).resolve().parents[2] / "frontend" / "dist"


@app.get("/runtime-config.js", include_in_schema=False)
@app.get("/config.js", include_in_schema=False)
async def frontend_runtime_config() -> Response:
    public = {
        "serviceId": settings.service_id,
        "version": settings.app_version,
        "basePath": settings.base_path,
        "apiBasePath": f"{settings.base_path}api",
        "platformMode": settings.platform_mode,
        "platformOrigin": settings.platform_origin,
        "integrationMode": settings.platform_integration_mode,
    }
    script = "window.__IMOU_VIEWER_CONFIG__=" + json.dumps(public, separators=(",", ":")) + ";"
    return Response(
        script,
        media_type="application/javascript",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/{frontend_path:path}", include_in_schema=False)
async def frontend(frontend_path: str, request: Request) -> Response:
    if frontend_path.startswith(("api/", "platform/", "streams/", "tv/")):
        raise HTTPException(404, "Nie znaleziono zasobu")
    if not FRONTEND_DIR.exists():
        return HTMLResponse(
            "<h1>Podgląd kamer Imou</h1><p>Frontend nie został jeszcze zbudowany.</p>",
            status_code=503,
        )
    requested = (FRONTEND_DIR / frontend_path).resolve()
    try:
        requested.relative_to(FRONTEND_DIR.resolve())
    except ValueError as exc:
        raise HTTPException(400, "Nieprawidłowa ścieżka") from exc
    if requested.is_file():
        return FileResponse(requested)
    return FileResponse(FRONTEND_DIR / "index.html", headers={"Cache-Control": "no-cache"})
