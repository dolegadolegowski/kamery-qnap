from __future__ import annotations

import json
from uuid import uuid4

import httpx
import pytest

from backend.app.media import MediaGateway
from backend.app.models import CameraRecord, CameraStatus, StreamProfile, Transport
from backend.app.settings import Settings


def camera_record() -> CameraRecord:
    return CameraRecord(
        id=uuid4(),
        name="Wejście",
        host="192.168.77.120",
        rtsp_port=554,
        channel=1,
        stream_profile=StreamProfile.sub,
        rtsp_path="/cam/realmonitor?channel={channel}&subtype={subtype}",
        transport=Transport.tcp,
        username="viewer",
        password="test-secret",
    )


@pytest.mark.asyncio
async def test_missing_runtime_path_is_recreated(tmp_path):
    requests: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append((request.method, request.url.path))
        if request.method == "GET":
            return httpx.Response(404, request=request)
        return httpx.Response(200, json={}, request=request)

    gateway = MediaGateway(Settings(data_dir=tmp_path))
    await gateway.client.aclose()
    gateway.client = httpx.AsyncClient(
        base_url="http://mediamtx:9997",
        transport=httpx.MockTransport(handler),
    )
    try:
        camera = camera_record()
        runtime = await gateway.refresh_status(camera)
        assert runtime.status == CameraStatus.connecting
        assert requests == [
            ("GET", f"/v3/paths/get/{camera.media_path}"),
            ("POST", f"/v3/config/paths/add/{camera.media_path}"),
        ]
    finally:
        await gateway.close()


@pytest.mark.asyncio
async def test_nvr_path_is_kept_warm_with_selected_channel(tmp_path):
    configured: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        configured.update(json.loads(request.content))
        return httpx.Response(200, json={}, request=request)

    gateway = MediaGateway(Settings(data_dir=tmp_path))
    await gateway.client.aclose()
    gateway.client = httpx.AsyncClient(
        base_url="http://mediamtx:9997",
        transport=httpx.MockTransport(handler),
    )
    try:
        camera = camera_record().model_copy(update={"channel": 8})
        await gateway.ensure_path(camera)
        assert configured["sourceOnDemand"] is False
        assert "channel=8&subtype=1" in str(configured["source"])
        assert configured["rtspTransport"] == "tcp"
    finally:
        await gateway.close()


@pytest.mark.asyncio
async def test_media_gateway_routes_rtsp_through_configured_host_relay(tmp_path):
    configured: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        configured.update(json.loads(request.content))
        return httpx.Response(200, json={}, request=request)

    gateway = MediaGateway(
        Settings(
            data_dir=tmp_path,
            rtsp_relay_host="host.docker.internal",
            rtsp_relay_port=18554,
        )
    )
    await gateway.client.aclose()
    gateway.client = httpx.AsyncClient(
        base_url="http://mediamtx:9997",
        transport=httpx.MockTransport(handler),
    )
    try:
        await gateway.ensure_path(camera_record())
        source = str(configured["source"])
        assert "@host.docker.internal:18554/" in source
        assert "192.168.77.120" not in source
    finally:
        await gateway.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        # MediaMTX 1.20, RTSP source timing out: "online" is true but no picture arrives
        (
            {"ready": False, "available": False, "online": True,
             "onlineTime": "0001-01-01T00:00:00Z"},
            CameraStatus.offline,
        ),
        ({"ready": True, "available": True, "online": True}, CameraStatus.online),
        # older MediaMTX without "available"/"online"
        ({"ready": True}, CameraStatus.online),
        ({"ready": False}, CameraStatus.offline),
    ],
)
async def test_only_a_delivered_picture_counts_as_online(tmp_path, payload, expected):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=payload, request=request)

    gateway = MediaGateway(Settings(data_dir=tmp_path))
    await gateway.client.aclose()
    gateway.client = httpx.AsyncClient(
        base_url="http://mediamtx:9997",
        transport=httpx.MockTransport(handler),
    )
    try:
        runtime = await gateway.refresh_status(camera_record())
        assert runtime.status == expected
    finally:
        await gateway.close()
