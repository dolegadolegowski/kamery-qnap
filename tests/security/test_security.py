from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from backend.app.main import app
from backend.app.models import CameraCreate, CameraUpdate, RecorderCreate


@pytest.mark.parametrize(
    "host",
    [
        "rtsp://192.168.77.102",
        "user:pass@192.168.77.102",
        "192.168.77.102/path",
        "192.168.77.102?query",
    ],
)
def test_camera_host_rejects_embedded_urls_and_credentials(host):
    with pytest.raises(ValidationError):
        CameraCreate(name="X", host=host, username="user", password="secret")


def test_rtsp_path_rejects_protocol_injection():
    with pytest.raises(ValidationError):
        CameraCreate(
            name="X",
            host="192.168.77.105",
            username="user",
            password="secret",
            rtspPath="/safe/rtsp://evil.invalid",
        )


def test_rtsp_path_rejects_unbounded_format_specifier():
    with pytest.raises(ValidationError):
        CameraCreate(
            name="X",
            host="192.168.77.105",
            username="user",
            password="secret",
            rtspPath="/camera/{channel:1000000}",
        )


@pytest.mark.parametrize(
    "model",
    [
        lambda password: CameraCreate(
            name="X", host="192.168.77.105", username="user", password=password
        ),
        lambda password: CameraUpdate(password=password),
        lambda password: RecorderCreate(
            host="192.168.77.105", username="user", password=password
        ),
    ],
)
def test_all_password_inputs_are_bounded(model):
    with pytest.raises(ValidationError):
        model("x" * 257)


@pytest.mark.parametrize("payload", [{"host": ""}, {"rtspPath": ""}])
def test_camera_update_rejects_empty_connection_fields(payload):
    with pytest.raises(ValidationError):
        CameraUpdate.model_validate(payload)


def test_validation_error_never_reflects_submitted_password():
    payload = {
        "name": "X",
        "host": "rtsp://invalid.example",
        "username": "viewer",
        "password": "unique-sensitive-value",
    }
    with TestClient(app) as client:
        response = client.post("/api/cameras", json=payload)
    assert response.status_code == 422
    assert "unique-sensitive-value" not in response.text
