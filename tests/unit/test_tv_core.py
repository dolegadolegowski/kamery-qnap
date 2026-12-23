from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from backend.app.crypto import CredentialCipher
from backend.app.hub import HubLink, door_info
from backend.app.layout import BUTTON_SLOT, LayoutError, LayoutStore, resolve
from backend.app.models import CameraRecord, StreamProfile, Transport
from backend.app.mosaic import MOSAIC_PATH, MosaicInput, MosaicManager, build_ffmpeg_argv
from backend.app.settings import Settings
from backend.app.tv_devices import PairingError, TvDeviceRegistry


def camera(channel: int, host: str = "192.168.77.110") -> CameraRecord:
    return CameraRecord(
        name=f"Kamera {channel}",
        host=host,
        rtsp_port=554,
        channel=channel,
        stream_profile=StreamProfile.sub,
        rtsp_path="/cam/realmonitor",
        transport=Transport.tcp,
        username="u",
        password="p",
    )


# ------------------------------------------------------------------------- layout
def test_default_layout_fills_around_the_center():
    cams = [camera(i) for i in range(1, 9)]
    slots = resolve(None, cams)
    assert slots[BUTTON_SLOT] is None
    assert [c.channel for c in slots if c is not None] == list(range(1, 9))
    assert slots[3] is not None and slots[3].channel == 4
    assert slots[5] is not None and slots[5].channel == 5


def test_layout_survives_reimport_by_channel_key():
    old = [camera(i) for i in range(1, 9)]
    stored = [
        {"cameraId": str(old[7].id), "channelKey": "192.168.77.110:554:8"},
        *[None] * 8,
    ]
    new = [camera(i) for i in range(1, 9)]  # same channels, new UUIDs
    slots = resolve(stored, new)
    assert slots[0] is not None and slots[0].channel == 8
    assert slots[BUTTON_SLOT] is None
    assert len({c.id for c in slots if c is not None}) == 8


def test_layout_ignores_center_and_duplicates(tmp_path: Path):
    cams = [camera(i) for i in range(1, 4)]
    stored = [
        {"cameraId": str(cams[0].id)},
        {"cameraId": str(cams[0].id)},
        None,
        None,
        {"cameraId": str(cams[1].id)},
    ]
    slots = resolve(stored, cams)
    assert slots[BUTTON_SLOT] is None
    assert slots[0] is cams[0]
    assert sum(1 for c in slots if c is not None) == 3


def test_layout_store_put_validation_and_reset(tmp_path: Path):
    store = LayoutStore(tmp_path / "layout.json")
    cams = [camera(i) for i in range(1, 9)]
    ids: list[str | None] = [str(c.id) for c in reversed(cams)]
    ids.insert(BUTTON_SLOT, None)
    resolved = asyncio.run(store.put(ids, cams))
    assert resolved.revision == 1
    assert resolved.slots[0] is not None and resolved.slots[0].channel == 8
    assert (tmp_path / "layout.json").stat().st_mode & 0o777 == 0o600
    again = asyncio.run(store.get(cams))
    assert [c.channel if c else None for c in again.slots] == [8, 7, 6, 5, None, 4, 3, 2, 1]

    with pytest.raises(LayoutError):
        asyncio.run(store.put(ids[:8], cams))
    bad_center = list(ids)
    bad_center[BUTTON_SLOT] = str(cams[0].id)
    with pytest.raises(LayoutError):
        asyncio.run(store.put(bad_center, cams))
    duplicate = list(ids)
    duplicate[1] = duplicate[0]
    with pytest.raises(LayoutError):
        asyncio.run(store.put(duplicate, cams))
    unknown = list(ids)
    unknown[0] = "00000000-0000-0000-0000-000000000000"
    with pytest.raises(LayoutError):
        asyncio.run(store.put(unknown, cams))

    reset = asyncio.run(store.reset(cams))
    assert reset.revision == 2
    assert reset.slots[0] is not None and reset.slots[0].channel == 1


# ------------------------------------------------------------------------- mosaic
def test_ffmpeg_argv_is_a_safe_3x3_stack():
    inputs = [MosaicInput(f"cam_{i}") for i in range(9)]
    inputs[2] = MosaicInput(None)
    argv = build_ffmpeg_argv(
        inputs, ffmpeg="/usr/bin/ffmpeg", rtsp_base="rtsp://mediamtx:8554",
        fps=15, bitrate_kbps=4000, threads=2, nice="/usr/bin/nice",
    )
    assert argv[:3] == ["/usr/bin/nice", "-n", "10"]
    assert argv[3] == "/usr/bin/ffmpeg"
    joined = " ".join(argv)
    assert "rtsp://mediamtx:8554/cam_4" not in joined  # slot 4 is the wicket button
    assert "rtsp://mediamtx:8554/cam_2" not in joined  # empty slot
    assert "lavfi" not in joined  # empty tiles come from xstack's fill, not a t=0 source
    assert argv.count("-i") == 7
    assert argv.count("-use_wallclock_as_timestamps") == 7
    # tiles are stretched to 16:9 (squeezed 640x480 substreams), never letterboxed
    assert "force_original_aspect_ratio" not in joined
    layout = "0_0|640_0|0_360|1280_360|0_720|640_720|1280_720"
    assert f"xstack=inputs=7:layout={layout}:fill=black" in joined
    assert argv[-1] == f"rtsp://mediamtx:8554/{MOSAIC_PATH}"
    assert "-g" in argv and argv[argv.index("-g") + 1] == "15"
    assert argv[argv.index("-fps_mode") + 1] == "cfr"
    with pytest.raises(ValueError):
        build_ffmpeg_argv(inputs[:8], ffmpeg="f", rtsp_base="r", fps=15, bitrate_kbps=1, threads=1)


def test_ffmpeg_argv_with_one_or_no_camera():
    one = [MosaicInput(None)] * 9
    one = list(one)
    one[8] = MosaicInput("cam_8")
    argv = build_ffmpeg_argv(one, ffmpeg="f", rtsp_base="rtsp://m:8554", fps=15,
                             bitrate_kbps=4000, threads=2)
    assert "pad=1920:1080:1280:720:color=black" in " ".join(argv)
    none = build_ffmpeg_argv([MosaicInput(None)] * 9, ffmpeg="f", rtsp_base="rtsp://m:8554",
                             fps=15, bitrate_kbps=4000, threads=2)
    assert "color=c=black:s=1920x1080:r=15" in none and "rtsp://m:8554/tv_mosaic" in none


class FakeProc:
    def __init__(self) -> None:
        self.returncode: int | None = None
        self.stdout = asyncio.StreamReader()
        self.stderr = asyncio.StreamReader()
        self.terminated = False

    def terminate(self) -> None:
        self.terminated = True
        self.returncode = -15
        self.stdout.feed_eof()
        self.stderr.feed_eof()

    def kill(self) -> None:
        self.terminate()

    async def wait(self) -> int:
        return self.returncode or 0


def test_mosaic_manager_on_demand_restart_and_idle():
    async def scenario() -> None:
        now = [100.0]
        procs: list[FakeProc] = []

        async def spawn(*argv: str, **_: Any) -> FakeProc:
            proc = FakeProc()
            procs.append(proc)
            return proc

        async def inputs() -> list[MosaicInput]:
            return [MosaicInput(None)] * 9

        manager = MosaicManager(
            ffmpeg="ffmpeg", rtsp_base="rtsp://m:8554", fps=15, bitrate_kbps=4000, threads=2,
            idle_seconds=90, inputs=inputs, clock=lambda: now[0], spawn=spawn,
        )
        await manager.step()
        assert procs == []  # nobody watching
        manager.touch()
        await manager.step()
        assert len(procs) == 1 and manager.running
        procs[0].stdout.feed_data(b"frame=10\n")
        await asyncio.sleep(0)
        manager.request_restart()
        now[0] += 1
        await manager.step()
        assert len(procs) == 1  # debounced
        now[0] += 2
        await manager.step()
        assert procs[0].terminated and len(procs) == 2
        now[0] += 91  # no TV for longer than idle_seconds
        await manager.step()
        assert procs[1].terminated and not manager.running
        await manager.close()

    asyncio.run(scenario())


def test_mosaic_manager_always_on_runs_without_viewers():
    async def scenario() -> None:
        now = [0.0]
        procs: list[FakeProc] = []

        async def spawn(*argv: str, **_: Any) -> FakeProc:
            proc = FakeProc()
            procs.append(proc)
            return proc

        async def inputs() -> list[MosaicInput]:
            return [MosaicInput(None)] * 9

        manager = MosaicManager(
            ffmpeg="ffmpeg", rtsp_base="rtsp://m:8554", fps=15, bitrate_kbps=4000, threads=2,
            idle_seconds=90, always_on=True, inputs=inputs, clock=lambda: now[0], spawn=spawn,
        )
        await manager.step()
        assert len(procs) == 1 and manager.running  # started with nobody watching
        procs[0].stdout.feed_data(b"frame=1\n")
        await asyncio.sleep(0)
        now[0] += 10
        procs[0].stdout.feed_data(b"frame=2\n")
        await asyncio.sleep(0)
        now[0] += 5
        await manager.step()
        assert manager.running and not procs[0].terminated  # never stopped for idleness
        await manager.close()

    asyncio.run(scenario())


def test_mosaic_manager_switches_between_eco_and_fast_without_a_restart():
    async def scenario() -> None:
        now = [0.0]
        procs: list[FakeProc] = []

        async def spawn(*argv: str, **_: Any) -> FakeProc:
            procs.append(FakeProc())
            return procs[-1]

        async def inputs() -> list[MosaicInput]:
            return [MosaicInput(None)] * 9

        manager = MosaicManager(
            ffmpeg="ffmpeg", rtsp_base="rtsp://m:8554", fps=15, bitrate_kbps=4000, threads=2,
            idle_seconds=90, inputs=inputs, clock=lambda: now[0], spawn=spawn,
        )
        await manager.step()
        assert not procs  # eco: nobody watches
        manager.set_always_on(True)
        await manager.step()
        assert len(procs) == 1 and manager.running
        manager.touch()  # a TV starts watching, then somebody picks eco: it keeps its picture
        manager.set_always_on(False)
        now[0] += 5
        await manager.step()
        assert len(procs) == 1 and not procs[0].terminated
        now[0] += 91
        await manager.step()
        assert procs[0].terminated and not manager.running
        await manager.close()

    asyncio.run(scenario())


def test_mosaic_manager_backs_off_after_a_crash():
    async def scenario() -> None:
        now = [0.0]
        procs: list[FakeProc] = []

        async def spawn(*argv: str, **_: Any) -> FakeProc:
            proc = FakeProc()
            procs.append(proc)
            return proc

        async def inputs() -> list[MosaicInput]:
            return [MosaicInput(None)] * 9

        manager = MosaicManager(
            ffmpeg="ffmpeg", rtsp_base="rtsp://m:8554", fps=15, bitrate_kbps=4000, threads=2,
            idle_seconds=90, inputs=inputs, clock=lambda: now[0], spawn=spawn,
        )
        manager.touch()
        await manager.step()
        procs[0].stderr.feed_data(b"Connection refused\n")
        await asyncio.sleep(0)
        procs[0].terminate()
        procs[0].returncode = 1
        await manager.step()
        assert manager.last_error and "kod 1" in manager.last_error
        assert len(procs) == 1  # waits for the back-off
        now[0] += 2.1
        await manager.step()
        assert len(procs) == 2
        await manager.close()

    asyncio.run(scenario())


# ------------------------------------------------------------------------ devices
def test_tv_pairing_flow(tmp_path: Path):
    async def scenario() -> None:
        now = [0.0]
        registry = TvDeviceRegistry(tmp_path / "tv.json", clock=lambda: now[0])
        with pytest.raises(PairingError) as bad:
            await registry.request("")
        assert bad.value.error == "bad-name"
        pending = await registry.request("TV salon")
        assert len(pending.code) == 6 and pending.code.isdigit()
        with pytest.raises(PairingError) as fast:
            await registry.request("Inny")
        assert fast.value.status == 429
        assert await registry.status(pending.request_id) == {"state": "pending"}
        listing = await registry.listing()
        assert listing["pending"][0]["code"] == pending.code
        assert await registry.approve("000000") is None or pending.code == "000000"
        device = await registry.approve(pending.code)
        assert device is not None
        approved = await registry.status(pending.request_id)
        assert approved is not None and approved["state"] == "approved"
        token = approved["token"]
        assert await registry.status(pending.request_id) is None  # delivered once
        assert (await registry.authenticate(token)) is not None
        assert await registry.authenticate("wrong") is None
        assert token not in (tmp_path / "tv.json").read_text()
        reloaded = TvDeviceRegistry(tmp_path / "tv.json")
        assert (await reloaded.authenticate(token)) is not None
        assert await reloaded.remove(device.id)
        assert await reloaded.authenticate(token) is None

        now[0] += 10
        second = await registry.request("Drugi TV")
        assert await registry.reject(second.code)
        assert await registry.status(second.request_id) == {"state": "rejected"}
        now[0] += 10
        third = await registry.request("Trzeci TV")
        now[0] += 301
        assert await registry.status(third.request_id) is None  # expired

    asyncio.run(scenario())


# ---------------------------------------------------------------------------- hub
def make_hub(tmp_path: Path, handler: Any) -> HubLink:
    settings = Settings(data_dir=tmp_path)
    cipher = CredentialCipher(settings)

    async def no_sleep(_: float) -> None:
        return None

    return HubLink(
        "http://hub.test:8090", tmp_path / "hub.enc.json", cipher,
        transport=httpx.MockTransport(handler), sleep=no_sleep,
    )


def hub_handler(state: dict[str, Any]) -> Any:
    def handle(request: httpx.Request) -> httpx.Response:
        state.setdefault("calls", []).append((request.method, request.url.path))
        path = request.url.path
        if path == "/healthz":
            return httpx.Response(200, json={"ok": True})
        if path == "/api/info":
            return httpx.Response(200, json={"service": "domofon", "api": 1})
        if path == "/api/pair/request":
            assert "origin" not in request.headers
            assert json.loads(request.content) == {"name": "Kamery Imou", "kind": "automation"}
            return httpx.Response(200, json={"requestId": "r" * 32, "code": "123456"})
        if path.startswith("/api/pair/status/"):
            if state.get("approve"):
                approved = {"state": "approved", "token": "hub-token", "clientId": "automation-1"}
                return httpx.Response(200, json=approved)
            return httpx.Response(200, json={"state": "pending"})
        if path == "/api/state":
            if request.headers.get("x-domofon-token") != state.get("valid", "hub-token"):
                return httpx.Response(401, json={"error": "unauthorized"})
            return httpx.Response(
                200, json={"door": {"type": "hikconnect", "enabled": True, "available": True}}
            )
        if path == "/api/door/open":
            status, body = state.get("door", (200, {"ok": True, "ms": 412}))
            headers = {"Retry-After": "3"} if status == 429 else None
            return httpx.Response(status, json=body, headers=headers)
        return httpx.Response(404)

    return handle


def test_hub_link_pairs_polls_and_opens(tmp_path: Path):
    async def scenario() -> None:
        state: dict[str, Any] = {}
        hub = make_hub(tmp_path, hub_handler(state))
        assert (await hub.open_door()).status == 503
        await hub.tick()
        assert hub.state == "pairing" and hub.public()["code"] == "123456"
        await hub.tick()
        assert hub.state == "pairing"
        state["approve"] = True
        await hub.tick()
        assert hub.state == "paired" and hub.client_id == "automation-1"
        stored = (tmp_path / "hub.enc.json").read_text()
        assert "hub-token" not in stored
        await hub.tick()
        assert hub.door.available and hub.door.reason is None

        result = await hub.open_door()
        assert result.status == 200 and result.body["ok"] is True
        state["door"] = (429, {"ok": False, "error": "too-fast", "code": "TOO_FAST"})
        result = await hub.open_door()
        assert result.status == 429 and result.retry_after == "3"
        state["door"] = (404, {"ok": False, "error": "disabled", "code": "DISABLED"})
        assert (await hub.open_door()).body["code"] == "DISABLED"
        opens = [c for c in state["calls"] if c[1] == "/api/door/open"]
        assert len(opens) == 3  # never retried

        reloaded = make_hub(tmp_path, hub_handler(state))
        assert reloaded.state == "paired"
        state["valid"] = "other"
        await reloaded.tick()
        assert reloaded.state == "auth-failed" and not (tmp_path / "hub.enc.json").exists()
        await hub.close()
        await reloaded.close()

    asyncio.run(scenario())


def test_hub_unreachable_and_door_errors(tmp_path: Path):
    async def scenario() -> None:
        def down(_: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("refused")

        hub = make_hub(tmp_path, down)
        await hub.tick()
        assert hub.state == "unreachable" and hub.door.reason == "hub-unreachable"
        hub._token = "t"  # noqa: SLF001 - simulate a paired link
        result = await hub.open_door()
        assert result.status == 502 and result.body["code"] == "HUB_UNREACHABLE"
        await hub.close()

    asyncio.run(scenario())


def test_door_info_mapping():
    assert door_info({"available": True}).available
    assert door_info({"available": False, "enabled": False}).reason == "disabled"
    assert door_info({"type": "none"}).reason == "not-configured"
    assert door_info({"type": "hikconnect"}).available  # hub before 1.3.0
