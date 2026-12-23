from __future__ import annotations

from fastapi.testclient import TestClient

from backend.app.main import app


def test_platform_endpoints_are_safe_and_versioned():
    with TestClient(app) as client:
        live = client.get("/platform/health/live")
        assert live.status_code == 200
        assert live.json()["version"] == "0.5.0"

        metadata = client.get("/platform/metadata")
        assert metadata.status_code == 200
        serialized = metadata.text.lower()
        assert "password" not in serialized
        assert "token" not in serialized


def test_prefixed_runtime_endpoint_works():
    with TestClient(app) as client:
        response = client.get("/services/imou-camera-viewer/api/runtime")
        assert response.status_code == 200
        assert response.json()["basePath"] == "/services/imou-camera-viewer/"

        frontend_config = client.get("/services/imou-camera-viewer/runtime-config.js")
        assert frontend_config.status_code == 200
        assert '"serviceId":"imou-camera-viewer"' in frontend_config.text
        assert '"integrationMode":' in frontend_config.text
        assert "password" not in frontend_config.text.lower()
        assert "token" not in frontend_config.text.lower()


def test_create_and_list_camera_without_returning_password():
    payload = {
        "name": "Testowa kamera",
        "host": "192.168.50.51",
        "username": "viewer",
        "password": "do-not-return",
        "channel": 1,
        "streamProfile": "sub",
    }
    with TestClient(app) as client:
        created = client.post("/api/cameras", json=payload)
        assert created.status_code == 201, created.text
        assert "password" not in created.text.lower().replace("passwordconfigured", "")
        assert created.json()["passwordConfigured"] is True
        assert "username" not in created.json()

        listed = client.get("/api/cameras")
        assert listed.status_code == 200
        assert any(item["name"] == "Testowa kamera" for item in listed.json())
        assert all("username" not in item for item in listed.json())


def test_recorder_location_is_propagated_to_every_channel():
    payload = {
        "namePrefix": "Magazyn",
        "location": "Hala północna",
        "host": "192.168.50.60",
        "username": "viewer",
        "password": "test-secret",
        "channelCount": 2,
        "streamProfile": "sub",
    }
    with TestClient(app) as client:
        response = client.post("/api/recorders/dahua", json=payload)
        assert response.status_code == 201, response.text
        assert response.json()["count"] == 2
        assert {item["location"] for item in response.json()["created"]} == {
            "Hala północna"
        }


def test_recorder_can_atomically_replace_direct_cameras():
    with TestClient(app) as client:
        old = client.post(
            "/api/cameras",
            json={
                "name": "Stare połączenie bezpośrednie",
                "host": "192.168.50.71",
                "username": "viewer",
                "password": "test-secret",
            },
        )
        assert old.status_code == 201, old.text

        response = client.post(
            "/api/recorders/dahua",
            json={
                "namePrefix": "NVR",
                "host": "192.168.50.70",
                "username": "viewer",
                "password": "test-secret",
                "channelCount": 8,
                "streamProfile": "sub",
                "replaceAllExisting": True,
            },
        )
        assert response.status_code == 201, response.text
        assert response.json()["count"] == 8

        listed = client.get("/api/cameras")
        assert listed.status_code == 200
        assert len(listed.json()) == 8
        assert {item["host"] for item in listed.json()} == {"192.168.50.70"}
        assert {item["channel"] for item in listed.json()} == set(range(1, 9))


def test_null_patch_is_rejected_without_corrupting_camera():
    payload = {
        "name": "Bezpieczna aktualizacja",
        "host": "192.168.50.61",
        "username": "viewer",
        "password": "test-secret",
    }
    with TestClient(app) as client:
        created = client.post("/api/cameras", json=payload)
        assert created.status_code == 201, created.text
        camera_id = created.json()["id"]

        rejected = client.patch(f"/api/cameras/{camera_id}", json={"name": None})
        assert rejected.status_code == 422

        listed = client.get("/api/cameras")
        persisted = next(item for item in listed.json() if item["id"] == camera_id)
        assert persisted["name"] == "Bezpieczna aktualizacja"
