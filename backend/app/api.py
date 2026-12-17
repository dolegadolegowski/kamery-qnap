from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Annotated, Any, cast
from uuid import UUID

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.responses import JSONResponse, RedirectResponse, StreamingResponse

from .auth import UserContext, current_user, require_permission, settings_write_guard
from .media import CameraRuntimeStatus, MediaGateway, MediaGatewayError
from .models import (
    CameraCreate,
    CameraRecord,
    CameraResponse,
    CameraUpdate,
    RecorderCreate,
    RecorderCreateResponse,
    RuntimeConfig,
)
from .network import CameraNetworkError, validate_camera_destination
from .notifications import NotificationClient
from .settings import Settings, get_settings
from .store import CameraNotFoundError, CameraStore
from .streams import proxy_stream
from .update_status import read_update_status

router = APIRouter()


def _store(request: Request) -> CameraStore:
    return cast(CameraStore, request.app.state.camera_store)


def _media(request: Request) -> MediaGateway:
    return cast(MediaGateway, request.app.state.media_gateway)


def _notifications(request: Request) -> NotificationClient:
    return cast(NotificationClient, request.app.state.notifications)


def _camera_response(
    camera: Any,
    runtime: CameraRuntimeStatus,
    settings: Settings,
    slot: int | None = None,
) -> CameraResponse:
    return CameraResponse(
        id=camera.id,
        name=camera.name,
        location=camera.location,
        host=camera.host,
        rtsp_port=camera.rtsp_port,
        channel=camera.channel,
        stream_profile=camera.stream_profile,
        transport=camera.transport,
        enabled=camera.enabled,
        password_configured=bool(camera.password),
        status=runtime.status,
        status_message=runtime.message,
        last_seen_at=runtime.last_seen_at,
        stream_url=f"{settings.base_path}streams/{camera.media_path}/index.m3u8",
        slot=slot,
    )


@router.get("/api/runtime", response_model=RuntimeConfig)
async def runtime_config(
    user: UserContext = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> RuntimeConfig:
    return RuntimeConfig(
        service_id=settings.service_id,
        version=settings.app_version,
        base_path=settings.base_path,
        api_base_path=f"{settings.base_path}api",
        platform_mode=settings.platform_mode,
        permissions=sorted(user.permissions),
        platform_origin=settings.platform_origin,
        integration_mode=settings.platform_integration_mode,
    )


@router.get("/api/updates", dependencies=[Depends(require_permission("read"))])
async def update_status(settings: Settings = Depends(get_settings)) -> dict[str, Any]:
    """State of the QNAP self-updater ({"available": false} elsewhere)."""

    return read_update_status(settings.updater_status_file)


@router.post("/api/session", status_code=status.HTTP_204_NO_CONTENT)
async def establish_media_session(
    request: Request,
    user: UserContext = Depends(current_user),
    settings: Settings = Depends(get_settings),
) -> Response:
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    if settings.platform_mode == "managed":
        authorization = request.headers.get("Authorization", "")
        if not authorization.startswith("Bearer "):
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST,
                "Wymagany świeży token platformy",
            )
        secure_cookie = bool(
            settings.platform_origin and settings.platform_origin.startswith("https://")
        )
        response.set_cookie(
            "imou_platform_session",
            authorization[7:].strip(),
            secure=secure_cookie,
            httponly=True,
            samesite="none" if secure_cookie else "lax",
            path=settings.base_path,
        )
    return response


@router.get(
    "/api/cameras",
    response_model=list[CameraResponse],
    dependencies=[Depends(require_permission("read"))],
)
async def list_cameras(
    request: Request,
    settings: Settings = Depends(get_settings),
) -> list[CameraResponse]:
    store, media = _store(request), _media(request)
    cameras = await store.list()
    statuses = await asyncio.gather(*(media.refresh_status(camera) for camera in cameras))
    layout_store = getattr(request.app.state, "layout_store", None)
    resolved = (
        await layout_store.get([camera for camera in cameras if camera.enabled])
        if layout_store is not None
        else None
    )
    return [
        _camera_response(
            camera, runtime, settings, resolved.slot_of(camera.id) if resolved else None
        )
        for camera, runtime in zip(cameras, statuses, strict=True)
    ]


@router.post(
    "/api/cameras",
    response_model=CameraResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(settings_write_guard)],
)
async def create_camera(
    payload: CameraCreate,
    request: Request,
    settings: Settings = Depends(get_settings),
) -> CameraResponse:
    try:
        await validate_camera_destination(payload.host, settings)
    except CameraNetworkError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc
    store, media = _store(request), _media(request)
    camera = await store.add(payload)
    try:
        await media.ensure_path(camera)
    except MediaGatewayError:
        pass
    _notifications(request).send(
        severity="success",
        category="camera",
        title="Dodano kamerę",
        message=f"Kamera „{camera.name}” została dodana.",
        deduplication_key=f"camera-{camera.id}-created",
        action_path=settings.base_path,
    )
    return _camera_response(camera, media.cached_status(camera), settings)


@router.patch(
    "/api/cameras/{camera_id}",
    response_model=CameraResponse,
    dependencies=[Depends(settings_write_guard)],
)
async def update_camera(
    camera_id: UUID,
    payload: CameraUpdate,
    request: Request,
    settings: Settings = Depends(get_settings),
) -> CameraResponse:
    if payload.host is not None:
        try:
            await validate_camera_destination(payload.host, settings)
        except CameraNetworkError as exc:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc
    store, media = _store(request), _media(request)
    try:
        camera = await store.update(camera_id, payload)
    except CameraNotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nie znaleziono kamery") from exc
    try:
        await media.ensure_path(camera)
    except MediaGatewayError:
        pass
    return _camera_response(camera, media.cached_status(camera), settings)


@router.delete(
    "/api/cameras/{camera_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(settings_write_guard)],
)
async def delete_camera(camera_id: UUID, request: Request) -> Response:
    store, media = _store(request), _media(request)
    try:
        camera = await store.delete(camera_id)
    except CameraNotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nie znaleziono kamery") from exc
    try:
        await media.delete_path(camera, ignore_missing=True)
    except MediaGatewayError:
        pass
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/api/cameras/{camera_id}/refresh",
    response_model=CameraResponse,
    dependencies=[Depends(require_permission("execute"))],
)
async def refresh_camera(
    camera_id: UUID,
    request: Request,
    settings: Settings = Depends(get_settings),
) -> CameraResponse:
    store, media = _store(request), _media(request)
    try:
        camera = await store.get(camera_id)
    except CameraNotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nie znaleziono kamery") from exc
    try:
        await media.ensure_path(camera)
    except MediaGatewayError:
        return _camera_response(camera, media.cached_status(camera), settings)
    runtime = await media.refresh_status(camera)
    return _camera_response(camera, runtime, settings)


@router.get(
    "/api/cameras/{camera_id}/live/index.m3u8",
    dependencies=[Depends(require_permission("read"))],
)
async def camera_live_redirect(
    camera_id: UUID,
    request: Request,
    settings: Settings = Depends(get_settings),
) -> RedirectResponse:
    try:
        camera = await _store(request).get(camera_id)
    except CameraNotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nie znaleziono kamery") from exc
    return RedirectResponse(
        f"{settings.base_path}streams/{camera.media_path}/index.m3u8",
        status_code=status.HTTP_307_TEMPORARY_REDIRECT,
    )


@router.post(
    "/api/recorders/dahua",
    response_model=RecorderCreateResponse,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(settings_write_guard)],
)
async def create_dahua_recorder(
    payload: RecorderCreate,
    request: Request,
    settings: Settings = Depends(get_settings),
) -> RecorderCreateResponse:
    try:
        await validate_camera_destination(payload.host, settings)
    except CameraNetworkError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc
    store, media = _store(request), _media(request)
    channels = range(payload.first_channel, payload.first_channel + payload.channel_count)
    cameras_payload = [
        CameraCreate(
            name=f"{payload.name_prefix} {channel}",
            location=payload.location,
            host=payload.host,
            rtsp_port=payload.rtsp_port,
            channel=channel,
            stream_profile=payload.stream_profile,
            transport=payload.transport,
            username=payload.username,
            password=payload.password,
        )
        for channel in channels
    ]
    removed: list[CameraRecord] = []
    if payload.replace_all_existing:
        cameras, removed = await store.replace_all(cameras_payload)
    elif payload.replace_existing_channels:
        replace_keys = {
            (payload.host, payload.rtsp_port, channel) for channel in channels
        }
        cameras, removed = await store.replace_many(cameras_payload, replace_keys)
    else:
        cameras = await store.add_many(cameras_payload)
    await asyncio.gather(
        *(media.delete_path(camera, ignore_missing=True) for camera in removed),
        return_exceptions=True,
    )
    await media.sync_all(cameras)
    responses = [
        _camera_response(camera, media.cached_status(camera), settings) for camera in cameras
    ]
    _notifications(request).send(
        severity="success",
        category="camera",
        title="Dodano rejestrator",
        message=f"Dodano {len(cameras)} kanałów rejestratora.",
        deduplication_key=f"recorder-{payload.host}-created",
        action_path=settings.base_path,
    )
    return RecorderCreateResponse(created=responses, count=len(responses))


@router.post(
    "/api/import/dahua-backup",
    response_model=RecorderCreateResponse,
    dependencies=[Depends(settings_write_guard)],
)
async def import_dahua_backup(
    request: Request,
    backup: Annotated[UploadFile, File(description="Zaszyfrowany backup Dahua/Imou")],
    replace_matching: Annotated[bool, Form()] = True,
    settings: Settings = Depends(get_settings),
) -> RecorderCreateResponse:
    maximum = 2 * 1024 * 1024
    content = await backup.read(maximum + 1)
    if not content or len(content) > maximum:
        raise HTTPException(
            status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            "Nieprawidłowy rozmiar backupu",
        )
    try:
        from .dahua_backup import parse_dahua_backup

        imported = parse_dahua_backup(content)
    except (ValueError, RuntimeError) as exc:
        # The parser exposes only non-secret diagnostics.
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc
    try:
        await asyncio.gather(
            *(
                validate_camera_destination(host, settings)
                for host in {camera.host for camera in imported}
            )
        )
    except CameraNetworkError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from exc
    store, media = _store(request), _media(request)
    if replace_matching:
        imported_keys = {(item.host, item.rtsp_port, item.channel) for item in imported}
        cameras, removed = await store.replace_many(imported, imported_keys)
    else:
        cameras, removed = await store.add_many(imported), []
    await asyncio.gather(
        *(media.delete_path(camera, ignore_missing=True) for camera in removed),
        return_exceptions=True,
    )
    await media.sync_all(cameras)
    responses = [
        _camera_response(camera, media.cached_status(camera), settings) for camera in cameras
    ]
    return RecorderCreateResponse(created=responses, count=len(responses))


@router.get("/platform/health/live")
async def health_live(settings: Settings = Depends(get_settings)) -> dict[str, object]:
    return {
        "serviceId": settings.service_id,
        "version": settings.app_version,
        "status": "healthy",
        "timestamp": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
    }


@router.get("/platform/health/ready")
async def health_ready(
    request: Request,
    settings: Settings = Depends(get_settings),
) -> JSONResponse:
    store_ready = settings.camera_store_path.exists()
    media_ready = await _media(request).healthy()
    ready = store_ready and media_ready
    payload = {
        "serviceId": settings.service_id,
        "version": settings.app_version,
        "status": "healthy" if ready else "not_ready",
        "timestamp": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "checks": {"storage": store_ready, "mediaGateway": media_ready},
    }
    return JSONResponse(payload, status_code=200 if ready else 503)


@router.get("/platform/version")
async def platform_version(settings: Settings = Depends(get_settings)) -> dict[str, str]:
    return {
        "serviceId": settings.service_id,
        "version": settings.app_version,
    }


@router.get("/platform/metadata")
async def platform_metadata(settings: Settings = Depends(get_settings)) -> dict[str, object]:
    return {
        "serviceId": settings.service_id,
        "name": "Podgląd kamer Imou",
        "version": settings.app_version,
        "apiVersion": "1",
        "platformContractVersion": "1",
        "capabilities": [
            "notifications",
            "managed-configuration",
            "hls-camera-preview",
            "dahua-backup-import",
            "tv-mosaic",
            "door-control",
        ],
    }


@router.get(
    "/streams/{stream_path:path}",
    dependencies=[Depends(require_permission("read"))],
)
async def proxy_hls(stream_path: str, request: Request) -> StreamingResponse:
    first_segment = stream_path.split("/", 1)[0]
    cameras = await _store(request).list()
    if first_segment not in {camera.media_path for camera in cameras if camera.enabled}:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Nie znaleziono strumienia")
    return await proxy_stream(_media(request), stream_path, request)
