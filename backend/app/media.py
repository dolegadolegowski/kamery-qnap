from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import UUID

import httpx

from .models import CameraRecord, CameraStatus
from .network import CameraNetworkError, build_rtsp_url, resolve_camera_destination
from .settings import Settings


class MediaGatewayError(RuntimeError):
    pass


@dataclass(slots=True)
class CameraRuntimeStatus:
    status: CameraStatus
    message: str | None = None
    last_seen_at: datetime | None = None


class MediaGateway:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.client = httpx.AsyncClient(
            base_url=settings.mediamtx_api_url,
            timeout=httpx.Timeout(settings.media_request_timeout_seconds),
        )
        self.hls_client = httpx.AsyncClient(
            base_url=settings.mediamtx_hls_url,
            timeout=httpx.Timeout(
                settings.media_request_timeout_seconds,
                read=None,
            ),
            follow_redirects=True,
        )
        self._status: dict[UUID, CameraRuntimeStatus] = {}

    async def close(self) -> None:
        await self.client.aclose()
        await self.hls_client.aclose()

    async def healthy(self) -> bool:
        try:
            response = await self.client.get("/v3/info")
            return response.is_success
        except httpx.HTTPError:
            return False

    async def sync_all(self, cameras: list[CameraRecord]) -> None:
        results = await asyncio.gather(
            *(self.ensure_path(camera) for camera in cameras),
            return_exceptions=True,
        )
        for camera, result in zip(cameras, results, strict=True):
            if isinstance(result, Exception):
                self._status[camera.id] = CameraRuntimeStatus(
                    CameraStatus.unavailable,
                    "Brama wideo jest chwilowo niedostępna",
                )

    async def ensure_path(self, camera: CameraRecord) -> None:
        if not camera.enabled:
            await self.delete_path(camera, ignore_missing=True)
            self._status[camera.id] = CameraRuntimeStatus(CameraStatus.disabled)
            return
        try:
            resolved_host = await resolve_camera_destination(camera.host, self.settings)
        except CameraNetworkError as exc:
            self._status[camera.id] = CameraRuntimeStatus(
                CameraStatus.unavailable,
                "Adres kamery nie przeszedł kontroli sieci",
            )
            raise MediaGatewayError("Camera destination validation failed") from exc
        payload = {
            "source": build_rtsp_url(
                camera,
                resolved_host=resolved_host,
                relay_host=self.settings.rtsp_relay_host,
                relay_port=self.settings.rtsp_relay_port,
            ),
            # Keep the NVR connection and HLS muxer warm so that opening the
            # service does not have to wait for a fresh RTSP handshake.
            "sourceOnDemand": False,
            "rtspTransport": camera.transport.value,
            "rtspAnyPort": False,
        }
        endpoint = f"/v3/config/paths/add/{camera.media_path}"
        try:
            response = await self.client.post(endpoint, json=payload)
            if response.status_code in (400, 409):
                response = await self.client.patch(
                    f"/v3/config/paths/patch/{camera.media_path}", json=payload
                )
            response.raise_for_status()
        except httpx.HTTPError as exc:
            self._status[camera.id] = CameraRuntimeStatus(
                CameraStatus.unavailable,
                "Nie udało się skonfigurować bramy wideo",
            )
            raise MediaGatewayError("MediaMTX path update failed") from exc
        self._status[camera.id] = CameraRuntimeStatus(
            CameraStatus.connecting, "Strumień jest przygotowywany w tle"
        )

    async def ensure_publisher_path(self, name: str) -> bool:
        """A MediaMTX path fed by a local publisher (the TV mosaic encoder)."""

        payload = {"source": "publisher"}
        try:
            response = await self.client.post(f"/v3/config/paths/add/{name}", json=payload)
            if response.status_code in (400, 409):
                response = await self.client.patch(
                    f"/v3/config/paths/patch/{name}", json=payload
                )
            return response.is_success
        except httpx.HTTPError:
            return False

    async def path_ready(self, name: str) -> bool:
        try:
            response = await self.client.get(f"/v3/paths/get/{name}")
            if response.status_code != 200:
                return False
            return bool(response.json().get("ready", False))
        except (httpx.HTTPError, ValueError):
            return False

    async def delete_path(self, camera: CameraRecord, *, ignore_missing: bool = False) -> None:
        try:
            response = await self.client.delete(f"/v3/config/paths/delete/{camera.media_path}")
            if response.status_code == 404 and ignore_missing:
                return
            response.raise_for_status()
        except httpx.HTTPError as exc:
            if not ignore_missing:
                raise MediaGatewayError("MediaMTX path deletion failed") from exc
        finally:
            self._status.pop(camera.id, None)

    async def refresh_status(self, camera: CameraRecord) -> CameraRuntimeStatus:
        if not camera.enabled:
            result = CameraRuntimeStatus(CameraStatus.disabled)
            self._status[camera.id] = result
            return result
        try:
            response = await self.client.get(f"/v3/paths/get/{camera.media_path}")
            if response.status_code == 404:
                # Runtime paths disappear when MediaMTX restarts and can also
                # be absent before the first source-on-demand viewer. Reapply
                # the in-memory configuration so playback can self-heal.
                try:
                    await self.ensure_path(camera)
                    result = self.cached_status(camera)
                except MediaGatewayError:
                    result = self.cached_status(camera)
            else:
                response.raise_for_status()
                payload = response.json()
                # Only "available" (older MediaMTX: "ready") means the camera delivers a
                # picture. MediaMTX 1.20 also reports "online": true, with a zero onlineTime,
                # for an always-on RTSP source that keeps timing out; trusting it kept a dead
                # camera in the TV mosaic, and ffmpeg then failed to start the whole mosaic.
                available = bool(payload.get("available", payload.get("ready", False)))
                if available:
                    result = CameraRuntimeStatus(
                        CameraStatus.online,
                        None,
                        datetime.now(UTC),
                    )
                else:
                    result = CameraRuntimeStatus(
                        CameraStatus.offline,
                        "Brak aktywnego strumienia z kamery",
                    )
        except (httpx.HTTPError, ValueError):
            result = CameraRuntimeStatus(
                CameraStatus.unavailable,
                "Nie można odczytać stanu bramy wideo",
            )
        previous = self._status.get(camera.id)
        if result.last_seen_at is None and previous is not None:
            result.last_seen_at = previous.last_seen_at
        self._status[camera.id] = result
        return result

    def cached_status(self, camera: CameraRecord) -> CameraRuntimeStatus:
        if not camera.enabled:
            return CameraRuntimeStatus(CameraStatus.disabled)
        return self._status.get(
            camera.id,
            CameraRuntimeStatus(CameraStatus.connecting, "Sprawdzanie strumienia"),
        )
