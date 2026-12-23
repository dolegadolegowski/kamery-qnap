from __future__ import annotations

import asyncio
import gzip
import io
import logging
import os
import signal
import stat
import subprocess
import sys
import tarfile
import threading
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from starlette.routing import Route

from backend.app.data_import import import_data_bundle
from backend.app.main import app
from backend.app.middleware import LanOnlyMiddleware, is_lan_address, is_local_host_name
from backend.app.mosaic import MosaicInput, MosaicManager, build_ffmpeg_argv
from backend.app.qnap import HubSupervisor, MediaMtxSupervisor, hub_config_path, mediamtx_config
from backend.app.settings import Settings, get_settings

TV = "http://testserver:8081"
CAMERAS = b'{"formatVersion": 1, "cameras": [{"id": "c1"}]}'


@pytest.mark.parametrize(
    ("host", "expected"),
    [
        ("192.168.77.239", True),
        ("10.1.2.3", True),
        ("172.20.0.5", True),
        ("127.0.0.1", True),
        ("169.254.10.1", True),
        ("::1", True),
        ("fd00::5", True),
        ("::ffff:192.168.77.105", True),
        ("fe80::1%eth0", True),
        ("8.8.8.8", False),
        ("203.0.113.5", False),
        ("::ffff:8.8.8.8", False),
        ("2001:4860::8888", False),
        ("testclient", False),
        ("", False),
        (None, False),
    ],
)
def test_lan_addresses(host, expected):
    assert is_lan_address(host) is expected


def test_lan_only_middleware_refuses_other_networks():
    inner = Starlette(routes=[Route("/", lambda request: PlainTextResponse("ok"))])
    wrapped = LanOnlyMiddleware(inner)
    with TestClient(wrapped, client=("192.168.77.130", 40000)) as lan:
        assert lan.get("/").text == "ok"
    with TestClient(wrapped, client=("8.8.8.8", 40000)) as outside:
        refused = outside.get("/")
        assert refused.status_code == 403 and refused.json() == {"error": "lan-only"}


def test_open_lan_tv_needs_no_pairing(monkeypatch):
    monkeypatch.setattr(get_settings(), "tv_open_lan", True)
    with TestClient(app, base_url=TV, client=("192.168.77.239", 40000)) as tv:
        info = tv.get("/tv/api/info").json()
        assert info["open"] is True
        state = tv.get("/tv/api/state")
        assert state.status_code == 200
        assert state.json()["mosaic"]["hls"] == "/tv/streams/tv_mosaic/index.m3u8"
        # the test hub is unreachable and unpaired: the door answers without acting
        door = tv.post("/tv/api/door/open")
        assert door.status_code == 503 and door.json()["code"] == "HUB_UNPAIRED"
    with TestClient(app, base_url=TV, client=("203.0.113.5", 40000)) as outside:
        assert outside.get("/tv/api/info").json()["open"] is False
        assert outside.get("/tv/api/state").status_code == 401


def test_pairing_still_required_when_open_lan_is_off():
    assert get_settings().tv_open_lan is False
    with TestClient(app, base_url=TV, client=("192.168.77.239", 40000)) as tv:
        assert tv.get("/tv/api/info").json()["open"] is False
        assert tv.get("/tv/api/state").status_code == 401


def _bundle(path: Path, members: dict[str, bytes], *, symlink: str | None = None) -> None:
    with tarfile.open(path, "w") as archive:
        for name, content in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
        if symlink:
            info = tarfile.TarInfo(symlink)
            info.type = tarfile.SYMTYPE
            info.linkname = "/etc/passwd"
            archive.addfile(info)


def test_data_bundle_is_imported_once_and_only_known_files(tmp_path):
    data, imports = tmp_path / "data", tmp_path / "import"
    imports.mkdir()
    _bundle(
        imports / "kamery-dane.tar",
        {
            "master.key": b"key",
            "cameras.enc.json": CAMERAS,
            "layout.json": b"{}",
            "../evil.json": b"x",
            "sub/hub.enc.json": b"x",
            "notes.txt": b"x",
        },
        symlink="hub.enc.json",
    )
    assert import_data_bundle(data, imports) == ["cameras.enc.json", "layout.json", "master.key"]
    assert sorted(item.name for item in data.iterdir()) == [
        "cameras.enc.json",
        "layout.json",
        "master.key",
    ]
    assert stat.S_IMODE((data / "master.key").stat().st_mode) == 0o600
    assert not (tmp_path / "evil.json").exists()
    # cameras exist now: a second start leaves the data alone
    (data / "master.key").write_bytes(b"changed")
    assert import_data_bundle(data, imports) == []
    assert (data / "master.key").read_bytes() == b"changed"


def test_incomplete_or_missing_bundle_is_ignored(tmp_path):
    data, imports = tmp_path / "data", tmp_path / "import"
    imports.mkdir()
    assert import_data_bundle(data, None) == []
    assert import_data_bundle(data, imports) == []
    _bundle(imports / "kamery-dane.tar", {"layout.json": b"{}"})
    assert import_data_bundle(data, imports) == []
    assert not data.exists()
    (imports / "kamery-dane.tar").write_bytes(b"not a tar")
    assert import_data_bundle(data, imports) == []


def test_mosaic_preset_reaches_ffmpeg():
    inputs = [MosaicInput(None)] * 9
    argv = build_ffmpeg_argv(
        inputs,
        ffmpeg="ffmpeg",
        rtsp_base="rtsp://127.0.0.1:18554",
        fps=12,
        bitrate_kbps=3000,
        threads=4,
        preset="superfast",
    )
    assert argv[argv.index("-preset") + 1] == "superfast"
    assert argv[-1] == "rtsp://127.0.0.1:18554/tv_mosaic"


def test_import_runs_after_a_start_without_the_bundle(tmp_path):
    """A first start without the bundle writes an empty camera list and a new key;
    the bundle uploaded later must still be imported on the next start."""

    data, imports = tmp_path / "data", tmp_path / "import"
    data.mkdir()
    imports.mkdir()
    (data / "cameras.enc.json").write_text('{"formatVersion": 1, "cameras": []}\n')
    (data / "master.key").write_bytes(b"auto-created")
    _bundle(imports / "kamery-dane.tar", {"master.key": b"moved", "cameras.enc.json": CAMERAS})
    assert import_data_bundle(data, imports) == ["cameras.enc.json", "master.key"]
    assert (data / "master.key").read_bytes() == b"moved"


def test_unreadable_camera_file_is_never_overwritten(tmp_path):
    data, imports = tmp_path / "data", tmp_path / "import"
    data.mkdir()
    imports.mkdir()
    (data / "cameras.enc.json").write_text("not json")
    _bundle(imports / "kamery-dane.tar", {"master.key": b"k", "cameras.enc.json": CAMERAS})
    assert import_data_bundle(data, imports) == []
    assert (data / "cameras.enc.json").read_text() == "not json"


def test_truncated_compressed_bundle_does_not_stop_the_start(tmp_path):
    data, imports = tmp_path / "data", tmp_path / "import"
    imports.mkdir()
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as archive:
        for name, content in {"master.key": b"k" * 5000, "cameras.enc.json": CAMERAS}.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
    packed = gzip.compress(raw.getvalue())
    (imports / "kamery-dane.tar").write_bytes(packed[: len(packed) // 2])
    assert import_data_bundle(data, imports) == []


def test_unsearchable_import_dir_does_not_stop_the_start(tmp_path):
    imports = tmp_path / "import"
    imports.mkdir()
    imports.chmod(0)
    try:
        assert import_data_bundle(tmp_path / "data", imports) == []
    finally:
        imports.chmod(0o700)


def _guarded(**kwargs: Any) -> TestClient:
    inner = Starlette(
        routes=[Route("/", lambda request: PlainTextResponse("ok"), methods=["GET", "POST"])]
    )
    return TestClient(LanOnlyMiddleware(inner, **kwargs), client=("192.168.77.130", 40000))


@pytest.mark.parametrize(
    ("host", "expected"),
    [
        ("192.168.77.105:8095", True),
        ("127.0.0.1:8095", True),
        ("[::1]:8091", True),
        ("localhost:8095", True),
        ("NAS-1:8095", True),
        ("nas-1.local:8095", True),
        ("nas-1.local.:8095", True),
        ("rebind.attacker.example:8095", False),
        ("8.8.8.8:8095", False),
        ("", False),
    ],
)
def test_local_host_names(host, expected):
    assert is_local_host_name(host) is expected


def test_allowed_hosts_extend_the_local_names():
    assert is_local_host_name("nas.example.org:8095", frozenset({"nas.example.org"}))


def test_foreign_host_header_is_refused():
    with _guarded() as client:
        refused = client.get("/", headers={"Host": "rebind.attacker.example:8095"})
        assert refused.status_code == 403 and refused.json() == {"error": "host-not-allowed"}
        assert client.get("/", headers={"Host": "192.168.77.105:8095"}).text == "ok"
    with _guarded(allowed_hosts=frozenset({"nas.example.org"})) as client:
        assert client.get("/", headers={"Host": "nas.example.org:8095"}).text == "ok"


def test_cross_site_writes_are_refused_but_tv_apps_and_own_pages_pass():
    host = {"Host": "192.168.77.105:8091"}
    with _guarded() as client:
        # a web page elsewhere posting to the door (no-cors fetch sends Origin)
        evil = client.post("/", headers={**host, "Origin": "http://evil.example"})
        assert evil.status_code == 403 and evil.json() == {"error": "cross-site"}
        assert client.post("/", headers={**host, "Origin": "null"}).status_code == 403
        assert client.post("/", headers={**host, "Sec-Fetch-Site": "cross-site"}).status_code == 403
        assert client.post("/", headers={**host, "Sec-Fetch-Site": "same-site"}).status_code == 403
        # the TV app sends neither Origin nor Sec-Fetch-Site
        assert client.post("/", headers=host).text == "ok"
        # the panel's own page posts same-origin
        own = {"Host": "192.168.77.105:8095", "Origin": "http://192.168.77.105:8095"}
        assert client.post("/", headers={**own, "Sec-Fetch-Site": "same-origin"}).text == "ok"
        # reading stays possible (GET is not state-changing)
        assert client.get("/", headers={**host, "Origin": "http://evil.example"}).text == "ok"


@pytest.mark.parametrize(
    "overrides",
    [
        {"TV_OPEN_LAN": "true", "LAN_ONLY": "true"},  # FORWARDED_ALLOW_IPS still "*"
        {"TV_OPEN_LAN": "true", "FORWARDED_ALLOW_IPS": "127.0.0.1"},  # without LAN_ONLY
        {"LAN_ONLY": "true", "FORWARDED_ALLOW_IPS": "*"},
    ],
)
def test_unsafe_lan_mode_combinations_are_refused(monkeypatch, overrides):
    for key, value in overrides.items():
        monkeypatch.setenv(key, value)
    with pytest.raises(ValueError):
        Settings()


def test_lan_modes_are_refused_in_the_portal(monkeypatch):
    monkeypatch.setenv("PLATFORM_MODE", "managed")
    monkeypatch.setenv("LAN_ONLY", "true")
    monkeypatch.setenv("FORWARDED_ALLOW_IPS", "127.0.0.1")
    with pytest.raises(ValueError, match="standalone"):
        Settings()


def test_portal_defaults_are_unchanged():
    settings = Settings()
    assert settings.main_listen_port == 8080
    assert settings.tv_listen_port == 8081
    assert settings.tv_open_lan is False
    assert settings.lan_only is False
    assert settings.forwarded_allow_ips == "*"
    assert settings.import_dir is None
    assert settings.mosaic_preset == "veryfast"


def test_qnap_settings_are_accepted(monkeypatch):
    for key, value in {
        "TV_OPEN_LAN": "true",
        "LAN_ONLY": "true",
        "FORWARDED_ALLOW_IPS": "127.0.0.1",
        "MAIN_LISTEN_PORT": "8095",
        "TV_LISTEN_PORT": "8091",
        "IMPORT_DIR": "/import",
        "MOSAIC_PRESET": "superfast",
    }.items():
        monkeypatch.setenv(key, value)
    settings = Settings()
    assert settings.tv_open_lan and settings.lan_only
    assert settings.main_listen_port == 8095 and str(settings.import_dir) == "/import"


def test_mediamtx_config_listens_on_loopback_only_and_locks_the_api():
    config = mediamtx_config("s3cret")
    for line in config.splitlines():
        if line.endswith("Address: 127.0.0.1:19997") or "Address:" not in line:
            continue
        assert "Address: 127.0.0.1:" in line, line
    assert "rtspTransports: [tcp]" in config
    for disabled in ("rtmp: no", "webrtc: no", "srt: no", "moq: no", "metrics: no", "pprof: no"):
        assert disabled in config
    # only the per-start user may use the API
    api_user = config.split("- user: app", 1)[1]
    assert "pass: s3cret" in api_user and "action: api" in api_user
    assert "action: api" not in config.split("- user: app", 1)[0]


def _script(tmp_path: Path, body: str) -> str:
    path = tmp_path / "fake-mediamtx"
    path.write_text("#!/bin/sh\n" + body + "\n")
    path.chmod(0o755)
    return str(path)


def test_supervisor_stops_the_container_when_mediamtx_dies(tmp_path):
    died = threading.Event()
    supervisor = MediaMtxSupervisor(
        binary=_script(tmp_path, "exit 3"), config=tmp_path / "m.yml", on_unexpected_exit=died.set
    )
    supervisor.start()
    assert died.wait(5)


def test_supervisor_stop_is_not_an_unexpected_exit(tmp_path):
    died = threading.Event()
    supervisor = MediaMtxSupervisor(
        binary=_script(tmp_path, "exec sleep 30"),
        config=tmp_path / "m.yml",
        on_unexpected_exit=died.set,
    )
    supervisor.start()
    for _ in range(50):
        if supervisor._process is not None:
            break
        threading.Event().wait(0.05)
    supervisor.stop()
    assert supervisor._process is not None and supervisor._process.poll() is not None
    assert not died.wait(0.5)


def test_mosaic_manager_passes_its_preset_to_ffmpeg():
    async def scenario() -> list[tuple[str, ...]]:
        calls: list[tuple[str, ...]] = []

        class Proc:
            returncode = None
            stdout = asyncio.StreamReader()
            stderr = asyncio.StreamReader()

            def terminate(self) -> None:
                self.returncode = 0

            def kill(self) -> None:
                self.returncode = -9

            async def wait(self) -> int:
                return 0

        async def spawn(*argv: str, **_: Any) -> Proc:
            calls.append(argv)
            return Proc()

        async def inputs() -> list[MosaicInput]:
            return [MosaicInput(None)] * 9

        manager = MosaicManager(
            ffmpeg="ffmpeg",
            rtsp_base="rtsp://m:8554",
            fps=12,
            bitrate_kbps=3000,
            threads=4,
            idle_seconds=90,
            preset="ultrafast",
            inputs=inputs,
            spawn=spawn,
        )
        manager.touch()
        await manager.step()
        return calls

    calls = asyncio.run(scenario())
    assert calls and calls[0][calls[0].index("-preset") + 1] == "ultrafast"


HUB_CONFIG = b'{"server": {"port": 8090}}'
HUB_STATE = {
    "domofon/state/clients.json": b'{"version": 1, "clients": []}',
    "domofon/state/hikconnect.json": b"{}",
}


def _mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def test_hub_files_are_imported_with_the_cameras(tmp_path):
    data, imports = tmp_path / "data", tmp_path / "import"
    imports.mkdir()
    _bundle(
        imports / "kamery-dane.tar",
        {
            "master.key": b"key",
            "cameras.enc.json": CAMERAS,
            "domofon/config.json": HUB_CONFIG,
            **HUB_STATE,
            "domofon/config.json.bak-1": b"x",
            "domofon/state/.clients.json.1.tmp": b"x",
            "domofon/../../escape.json": b"x",
        },
    )
    assert import_data_bundle(data, imports) == [
        "cameras.enc.json",
        "domofon/config.json",
        "domofon/state/clients.json",
        "domofon/state/hikconnect.json",
        "master.key",
    ]
    assert sorted(item.name for item in (data / "domofon").iterdir()) == ["config.json", "state"]
    assert sorted(item.name for item in (data / "domofon" / "state").iterdir()) == [
        "clients.json",
        "hikconnect.json",
    ]
    assert (data / "domofon" / "config.json").read_bytes() == HUB_CONFIG
    assert _mode(data / "domofon" / "config.json") == 0o600
    assert _mode(data / "domofon" / "state" / "hikconnect.json") == 0o600
    assert _mode(data / "domofon") == 0o700
    assert _mode(data / "domofon" / "state") == 0o700
    assert not (tmp_path / "escape.json").exists()


def test_hub_is_added_to_an_installation_that_has_its_cameras(tmp_path):
    data, imports = tmp_path / "data", tmp_path / "import"
    data.mkdir()
    imports.mkdir()
    (data / "cameras.enc.json").write_bytes(CAMERAS)
    (data / "master.key").write_bytes(b"current")
    _bundle(
        imports / "kamery-dane.tar",
        {
            "master.key": b"old",
            "cameras.enc.json": CAMERAS,
            "domofon/config.json": HUB_CONFIG,
            **HUB_STATE,
        },
    )
    assert import_data_bundle(data, imports) == [
        "domofon/config.json",
        "domofon/state/clients.json",
        "domofon/state/hikconnect.json",
    ]
    assert (data / "master.key").read_bytes() == b"current"


def test_hub_state_is_never_overwritten_once_the_hub_has_its_configuration(tmp_path):
    data, imports = tmp_path / "data", tmp_path / "import"
    (data / "domofon" / "state").mkdir(parents=True)
    imports.mkdir()
    (data / "cameras.enc.json").write_bytes(CAMERAS)
    (data / "domofon" / "config.json").write_bytes(b'{"changed": true}')
    (data / "domofon" / "state" / "hikconnect.json").write_bytes(b"refreshed session")
    _bundle(imports / "kamery-dane.tar", {"domofon/config.json": HUB_CONFIG, **HUB_STATE})
    assert import_data_bundle(data, imports) == []
    assert (data / "domofon" / "state" / "hikconnect.json").read_bytes() == b"refreshed session"
    assert (data / "domofon" / "config.json").read_bytes() == b'{"changed": true}'


def test_hub_state_without_its_configuration_is_not_imported(tmp_path):
    data, imports = tmp_path / "data", tmp_path / "import"
    data.mkdir()
    imports.mkdir()
    (data / "cameras.enc.json").write_bytes(CAMERAS)
    _bundle(imports / "kamery-dane.tar", HUB_STATE)
    assert import_data_bundle(data, imports) == []
    assert not (data / "domofon").exists()


def test_hub_only_bundle_on_an_empty_volume_imports_the_hub(tmp_path):
    data, imports = tmp_path / "data", tmp_path / "import"
    imports.mkdir()
    _bundle(imports / "kamery-dane.tar", {"domofon/config.json": HUB_CONFIG})
    assert import_data_bundle(data, imports) == ["domofon/config.json"]
    assert not (data / "cameras.enc.json").exists()


def test_hub_gets_only_its_own_environment(monkeypatch):
    monkeypatch.setenv("MEDIAMTX_API_URL", "http://app:s3cret@127.0.0.1:19997")
    monkeypatch.setenv("SERVICE_TOKEN", "s3cret")
    monkeypatch.setenv("TZ", "Europe/Warsaw")
    env = HubSupervisor(Path("/data/domofon/config.json")).environment()
    assert env["DOMOFON_CONFIG"] == "/data/domofon/config.json"
    assert "DOMOFON_PERFORMANCE_FILE" not in env
    shared = Path("/data/performance.json")
    with_file = HubSupervisor(Path("/data/domofon/config.json"), performance_file=shared)
    assert with_file.environment()["DOMOFON_PERFORMANCE_FILE"] == str(shared)
    assert env["TZ"] == "Europe/Warsaw"
    assert env["NODE_ENV"] == "production"
    assert "s3cret" not in "".join(env.values())
    assert not any(key.startswith(("MEDIAMTX", "SERVICE")) for key in env)


def test_hub_is_started_again_after_it_exits(tmp_path):
    starts = tmp_path / "starts"
    node = tmp_path / "fake-node"
    node.write_text(f'#!/bin/sh\necho "$1 $DOMOFON_CONFIG" >> {starts}\nexit 0\n')
    node.chmod(0o755)
    hub = HubSupervisor(tmp_path / "config.json", node=str(node), hub_dir=tmp_path)
    hub.restart_delay = lambda *_: 0.05  # type: ignore[method-assign]
    hub.start()
    for _ in range(100):
        if starts.exists() and len(starts.read_text().splitlines()) >= 3:
            break
        threading.Event().wait(0.05)
    hub.stop()
    lines = starts.read_text().splitlines()
    assert len(lines) >= 3
    assert lines[0] == f"src/main.js {tmp_path / 'config.json'}"


def test_hub_stop_ends_the_hub_and_does_not_restart_it(tmp_path):
    node = tmp_path / "fake-node"
    node.write_text("#!/bin/sh\nexec sleep 30\n")
    node.chmod(0o755)
    hub = HubSupervisor(tmp_path / "config.json", node=str(node), hub_dir=tmp_path)
    hub.start()
    for _ in range(50):
        if hub._process is not None:
            break
        threading.Event().wait(0.05)
    hub.stop()
    assert hub._process is not None and hub._process.poll() is not None
    threading.Event().wait(0.3)
    assert hub.starts == 1


def test_hub_restart_delays():
    assert HubSupervisor.restart_delay(0, 30.0, 1) == 1.0  # its own restart after a saved config
    assert HubSupervisor.restart_delay(0, 0.5, 1) == 2.0  # exits at once: treated as a failure
    assert HubSupervisor.restart_delay(2, 0.5, 3) == 8.0
    assert HubSupervisor.restart_delay(3, 0.5, 20) == 60.0


def test_hub_runs_only_with_an_existing_absolute_configuration(tmp_path):
    assert hub_config_path(None) is None
    assert hub_config_path("") is None
    assert hub_config_path("domofon/config.json") is None
    assert hub_config_path(str(tmp_path / "missing.json")) is None
    (tmp_path / "config.json").write_text("{}")
    assert hub_config_path(str(tmp_path / "config.json")) == tmp_path / "config.json"


def test_bundle_cut_at_a_member_boundary_is_not_imported(tmp_path):
    data, imports = tmp_path / "data", tmp_path / "import"
    imports.mkdir()
    full = tmp_path / "full.tar"
    _bundle(
        full,
        {
            "master.key": b"key",
            "cameras.enc.json": CAMERAS,
            "domofon/config.json": HUB_CONFIG,
            **HUB_STATE,
        },
    )
    with tarfile.open(full) as archive:
        cut = archive.getmember("domofon/state/clients.json").offset
    (imports / "kamery-dane.tar").write_bytes(full.read_bytes()[:cut])
    assert import_data_bundle(data, imports) == []
    assert not (data / "domofon").exists()
    assert not (data / "cameras.enc.json").exists()


def test_hub_configuration_without_state_is_imported_with_a_warning(tmp_path, caplog):
    data, imports = tmp_path / "data", tmp_path / "import"
    imports.mkdir()
    _bundle(imports / "kamery-dane.tar", {"domofon/config.json": HUB_CONFIG})
    with caplog.at_level(logging.WARNING, logger="backend.app.data_import"):
        assert import_data_bundle(data, imports) == ["domofon/config.json"]
    warning = next(r for r in caplog.records if r.getMessage() == "data_import_hub_without_state")
    assert warning.missing == ["domofon/state/clients.json", "domofon/state/hikconnect.json"]


def test_hub_stopped_before_its_first_start_is_never_started(tmp_path):
    node = tmp_path / "fake-node"
    node.write_text("#!/bin/sh\nexec sleep 30\n")
    node.chmod(0o755)
    hub = HubSupervisor(tmp_path / "config.json", node=str(node), hub_dir=tmp_path)
    hub.begin_stop()
    hub.start()
    hub.stop()
    assert hub.starts == 0 and hub._process is None


CONTAINER_STOP = """
import os, sys
from pathlib import Path
tmp = Path(sys.argv[1])
os.environ["NODE_BINARY"] = str(tmp / "fake-node")
os.environ["DOMOFON_HUB_DIR"] = str(tmp)
os.environ["DOMOFON_CONFIG"] = str(tmp / "config.json")
from backend.app import qnap

class FakeMediaMtx:
    def __init__(self, *args, **kwargs): pass
    def start(self): pass
    def wait_for_api(self, *args): return True
    def stop(self):
        import time
        time.sleep(0.2)  # MediaMTX takes a moment: the hub must not get a second SIGTERM
        (tmp / "mediamtx-stopped").write_text("yes")

async def app(scope, receive, send):
    while True:
        message = await receive()
        if message["type"] == "lifespan.startup":
            (tmp / "serving").write_text("yes")
            await send({"type": "lifespan.startup.complete"})
        elif message["type"] == "lifespan.shutdown":
            await send({"type": "lifespan.shutdown.complete"})
            return

def serve():
    import uvicorn
    uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=0, log_level="warning")).run()

qnap.CONFIG_PATH = tmp / "mediamtx.yml"
qnap.MediaMtxSupervisor = FakeMediaMtx
qnap.serve_main = serve
qnap.main()
"""


def test_container_stop_reaches_the_hub_and_mediamtx(tmp_path):
    """docker stop sends SIGTERM to python only; uvicorn re-raises it after its own
    shutdown, and the hub must still get its graceful stop (not a SIGKILL)."""

    events = tmp_path / "hub-events"
    node = tmp_path / "fake-node"
    # like Node's process.once('SIGTERM'): the first one starts a slow graceful stop
    # and restores the default action, so a second one kills it before "stopped"
    node.write_text(
        f"#!{sys.executable}\n"
        "import signal, sys, time\n"
        f"events = {str(events)!r}\n"
        "def log(word):\n"
        "    with open(events, 'a') as handle:\n"
        "        handle.write(word + '\\n')\n"
        "def on_term(*_):\n"
        "    signal.signal(signal.SIGTERM, signal.SIG_DFL)\n"
        "    log('term')\n"
        "    time.sleep(0.5)\n"
        "    log('stopped')\n"
        "    sys.exit(0)\n"
        "signal.signal(signal.SIGTERM, on_term)\n"
        "log('started')\n"
        "while True:\n"
        "    time.sleep(0.1)\n"
    )
    node.chmod(0o755)
    (tmp_path / "config.json").write_text("{}")
    script = tmp_path / "run.py"
    script.write_text(CONTAINER_STOP)
    root = Path(__file__).resolve().parents[2]
    env = {key: value for key, value in os.environ.items() if not key.startswith("DOMOFON")}
    env["PYTHONPATH"] = str(root)
    process = subprocess.Popen(  # noqa: S603
        [sys.executable, str(script), str(tmp_path)], cwd=root, env=env, start_new_session=True
    )
    try:
        for _ in range(200):
            if (tmp_path / "serving").exists() and events.exists():
                break
            threading.Event().wait(0.05)
        assert (tmp_path / "serving").exists() and events.exists()
        process.send_signal(signal.SIGTERM)
        assert process.wait(timeout=20) == 0
    finally:
        # never leave the python child or its fake hub behind
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    assert events.read_text().split() == ["started", "term", "stopped"]
    assert (tmp_path / "mediamtx-stopped").read_text() == "yes"


def test_qnap_yaml_sets_no_variable_of_the_image_env() -> None:
    """The updater drops container variables equal to the old image's ENV when it
    recreates a container; a YAML value equal to an ENV default would then silently
    follow a later default. So the two must never share a variable."""

    import re

    import yaml

    root = Path(__file__).resolve().parents[2]
    dockerfile = (root / "build" / "Qnap.Dockerfile").read_text(encoding="utf-8")
    image_env: set[str] = set()
    for block in re.findall(r"^ENV ((?:.*\\\n)*.*)$", dockerfile, re.M):
        image_env.update(re.findall(r"(?:^|\s)([A-Z][A-Z0-9_]*)=", block))
    assert {"DATA_DIR", "UPDATE_REPO"} <= image_env
    compose = yaml.safe_load((root / "platform" / "qnap" / "docker-compose.yml").read_text())
    for name, service in compose["services"].items():
        keys = set((service.get("environment") or {}).keys())
        assert not keys & image_env, f"{name}: {sorted(keys & image_env)}"
