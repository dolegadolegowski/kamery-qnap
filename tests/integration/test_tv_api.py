from __future__ import annotations

from fastapi.testclient import TestClient

from backend.app.main import app

TV = "http://testserver:8081"
HEADER = "X-Imou-Device-Token"


def pair(client: TestClient, tv: TestClient, name: str = "TV salon") -> str:
    requested = tv.post("/tv/api/pair/request", json={"name": name})
    assert requested.status_code == 200, requested.text
    body = requested.json()
    assert tv.get(f"/tv/api/pair/status/{body['requestId']}").json() == {"state": "pending"}
    listing = client.get("/api/tv/devices").json()
    assert any(item["code"] == body["code"] for item in listing["pending"])
    approved = client.post("/api/tv/pair/approve", json={"code": body["code"]})
    assert approved.status_code == 200, approved.text
    status = tv.get(f"/tv/api/pair/status/{body['requestId']}").json()
    assert status["state"] == "approved"
    return str(status["token"])


def test_tv_and_portal_listeners_are_separated():
    with TestClient(app) as client, TestClient(app, base_url=TV) as tv:
        assert tv.get("/tv/api/info").json()["service"] == "imou-camera-viewer"
        assert client.get("/tv/api/info").status_code == 404
        assert client.get("/services/imou-camera-viewer/tv/api/info").status_code == 404
        assert tv.get("/api/cameras").status_code == 404
        assert tv.get("/platform/health/live").status_code == 404
        assert tv.get("/services/imou-camera-viewer/api/cameras").status_code == 404


def test_tv_requires_device_token_and_serves_state():
    with TestClient(app) as client, TestClient(app, base_url=TV) as tv:
        assert tv.get("/tv/api/state").status_code == 401
        assert tv.get("/tv/api/state", headers={HEADER: "nope"}).status_code == 401
        token = pair(client, tv)
        state = tv.get("/tv/api/state", headers={HEADER: token})
        assert state.status_code == 200
        body = state.json()
        assert body["mosaic"]["buttonSlot"] == 4
        assert body["mosaic"]["hls"] == "/tv/streams/tv_mosaic/index.m3u8"
        assert len(body["cells"]) == 9 and body["cells"][4]["status"] == "button"
        assert body["door"]["available"] is False
        assert token not in state.text
        # only the mosaic stream is reachable from the TV
        other = tv.get("/tv/streams/cam_x/index.m3u8", headers={HEADER: token})
        assert other.status_code == 404
        assert tv.get("/tv/streams/tv_mosaic/index.m3u8").status_code == 401
        # the hub is not paired in tests: the door answers 503 without any retry
        door = tv.post("/tv/api/door/open", headers={HEADER: token})
        assert door.status_code == 503 and door.json()["code"] == "HUB_UNPAIRED"


def test_portal_layout_api_and_tv_device_management():
    with TestClient(app) as client, TestClient(app, base_url=TV) as tv:
        for channel in (1, 2, 3):
            created = client.post(
                "/api/cameras",
                json={
                    "name": f"Układ {channel}",
                    "host": "192.168.60.10",
                    "username": "viewer",
                    "password": "secret-value",
                    "channel": channel,
                    "streamProfile": "sub",
                },
            )
            assert created.status_code == 201, created.text
        layout = client.get("/api/layout").json()
        assert layout["slots"][4] == {"slot": 4, "cameraId": None, "name": None, "reserved": True}
        ids = [slot["cameraId"] for slot in layout["slots"]]
        assert sum(1 for item in ids if item) >= 3

        swapped = list(ids)
        swapped[0], swapped[8] = swapped[8], swapped[0]
        saved = client.put("/api/layout", json={"slots": swapped})
        assert saved.status_code == 200, saved.text
        assert saved.json()["revision"] == layout["revision"] + 1
        assert [slot["cameraId"] for slot in saved.json()["slots"]] == swapped

        center = list(ids)
        center[4] = ids[0]
        assert client.put("/api/layout", json={"slots": center}).status_code == 422
        assert client.put("/api/layout", json={"slots": ids[:8]}).status_code == 422

        listed = client.get("/api/cameras").json()
        assert all("slot" in item for item in listed)

        reset = client.delete("/api/layout")
        assert reset.status_code == 200

        token = pair(client, tv, "Salon")
        devices = client.get("/api/tv/devices").json()["devices"]
        device = next(item for item in devices if item["name"] == "Salon")
        assert "tokenHash" not in str(devices)
        assert client.delete(f"/api/tv/devices/{device['id']}").status_code == 204
        assert tv.get("/tv/api/state", headers={HEADER: token}).status_code == 401
        assert client.post("/api/tv/pair/approve", json={"code": "000000"}).status_code in (404,)

        hub = client.get("/api/hub").json()
        assert hub["state"] in {"unpaired", "pairing", "unreachable"}
        assert "token" not in {key.lower() for key in hub}


def test_metadata_announces_tv_capabilities():
    with TestClient(app) as client:
        capabilities = client.get("/platform/metadata").json()["capabilities"]
        assert "tv-mosaic" in capabilities and "door-control" in capabilities


def test_performance_switch_applies_at_once_and_is_stored():
    with TestClient(app) as client:
        service = app.state.tv_service
        first = client.get("/api/performance").json()
        assert first["mode"] == "eco" and first["source"] == "default"
        assert first["hubMosaic"] is None
        assert client.put("/api/performance", json={"mode": "turbo"}).status_code == 422
        fast = client.put("/api/performance", json={"mode": "fast"})
        assert fast.status_code == 200 and fast.json()["mode"] == "fast"
        assert service.mosaic.always_on is True
        assert '"fast"' in service.performance.path.read_text()
    with TestClient(app) as client:  # a restart keeps the choice
        assert client.get("/api/performance").json()["source"] == "user"
        assert app.state.tv_service.mosaic.always_on is True
        client.put("/api/performance", json={"mode": "eco"})
        assert app.state.tv_service.mosaic.always_on is False


def test_performance_switch_needs_the_settings_right(monkeypatch):
    from backend.app import auth

    monkeypatch.setattr(auth, "_read_optional_key", lambda _path: "klucz")
    with TestClient(app) as client:
        assert client.put("/api/performance", json={"mode": "fast"}).status_code == 403
        assert client.get("/api/performance").status_code == 200
