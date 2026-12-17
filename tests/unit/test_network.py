from __future__ import annotations

from uuid import uuid4

import pytest

from backend.app.models import CameraRecord, StreamProfile, Transport
from backend.app.network import (
    CameraNetworkError,
    build_rtsp_url,
    resolve_camera_destination,
    validate_camera_destination,
)
from backend.app.settings import Settings


def camera_record(**changes):
    values = {
        "id": uuid4(),
        "name": "Wejście",
        "host": "192.168.77.120",
        "rtsp_port": 554,
        "channel": 2,
        "stream_profile": StreamProfile.sub,
        "rtsp_path": "/cam/realmonitor?channel={channel}&subtype={subtype}",
        "transport": Transport.tcp,
        "username": "operator@example",
        "password": "p@ss:word/bezpieczne",
    }
    values.update(changes)
    return CameraRecord(**values)


def test_rtsp_url_encodes_credentials_and_selects_substream():
    url = build_rtsp_url(camera_record())
    assert "operator%40example" in url
    assert "p%40ss%3Aword%2Fbezpieczne" in url
    assert "channel=2&subtype=1" in url


def test_rtsp_url_can_pin_a_vetted_dns_result():
    url = build_rtsp_url(camera_record(host="camera.lan"), resolved_host="192.168.77.144")
    assert "@192.168.77.144:554/" in url
    assert "camera.lan" not in url


def test_rtsp_url_can_use_a_credential_free_host_relay():
    url = build_rtsp_url(
        camera_record(host="192.168.50.10"),
        resolved_host="192.168.50.10",
        relay_host="host.docker.internal",
        relay_port=18554,
    )
    assert "@host.docker.internal:18554/" in url
    assert "192.168.50.10" not in url
    assert "channel=2&subtype=1" in url


@pytest.mark.asyncio
async def test_private_camera_destination_is_allowed(tmp_path):
    await validate_camera_destination("192.168.50.10", Settings(data_dir=tmp_path))


@pytest.mark.asyncio
async def test_public_destination_is_blocked(tmp_path):
    with pytest.raises(CameraNetworkError):
        await validate_camera_destination("8.8.8.8", Settings(data_dir=tmp_path))


@pytest.mark.asyncio
async def test_public_mode_never_allows_loopback(tmp_path):
    settings = Settings(data_dir=tmp_path, allow_public_camera_hosts=True)
    with pytest.raises(CameraNetworkError):
        await validate_camera_destination("127.0.0.1", settings)


@pytest.mark.asyncio
async def test_local_hostname_is_resolved_to_a_pinned_private_ip(tmp_path, monkeypatch):
    def fake_getaddrinfo(*_args, **_kwargs):
        return [(2, 1, 6, "", ("192.168.20.40", 0))]

    monkeypatch.setattr("backend.app.network.socket.getaddrinfo", fake_getaddrinfo)
    resolved = await resolve_camera_destination("wejscie.lan", Settings(data_dir=tmp_path))
    assert resolved == "192.168.20.40"
