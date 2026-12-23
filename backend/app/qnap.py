"""Entry point of the standalone QNAP image (one container instead of the Portal's
app + MediaMTX pair).

MediaMTX runs as a child process with a configuration written at every start:
every listener on 127.0.0.1 only (host networking shares that loopback with the
whole NAS), RTSP over TCP only, and an API that needs a user and a password
generated for this start, so other programs on the NAS cannot read the camera
sources (they carry the camera passwords). Local readers and the mosaic
publisher need no password, as in the Portal's private Docker network.

When DOMOFON_CONFIG points at an existing file (normally imported from the data
bundle into the data volume), the Domofon hub (Node, the wicket and doorbell
service that used to run on the Mac) runs as a second child: started after the
import, restarted after every exit (the hub restarts itself with exit code 0
after a saved configuration), with only the environment it needs.

The app then runs in this process exactly as in the Portal image
(`backend.app.serve`). If MediaMTX exits unexpectedly the whole container stops
(SIGTERM to the app) and the restart policy starts both again: paths that the
app added through the API live only in MediaMTX's memory, so a lone MediaMTX
restart would leave the TV mosaic without its publisher path.
"""

from __future__ import annotations

import base64
import os
import secrets
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

from .data_import import BUNDLE_NAME, import_data_bundle
from .logging_config import configure_logging
from .serve import main as serve_main
from .settings import get_settings

MEDIAMTX = os.environ.get("MEDIAMTX_BINARY", "/usr/local/bin/mediamtx")
CONFIG_PATH = Path(os.environ.get("MEDIAMTX_CONFIG", "/tmp/mediamtx.yml"))  # noqa: S108 - tmpfs
API_PORT = int(os.environ.get("MEDIAMTX_API_PORT", "19997"))
RTSP_PORT = int(os.environ.get("MEDIAMTX_RTSP_PORT", "18554"))
HLS_PORT = int(os.environ.get("MEDIAMTX_HLS_PORT", "18888"))
API_USER = "app"
API_WAIT_S = 20.0
LOOPBACK = "['127.0.0.1/32', '::1/128']"
NODE = os.environ.get("NODE_BINARY", "/usr/local/bin/node")
HUB_DIR = Path(os.environ.get("DOMOFON_HUB_DIR", "/opt/domofon"))
HUB_ENV_KEYS = ("PATH", "TZ", "LANG", "LC_ALL", "DOMOFON_LOG_LEVEL")
HUB_STOP_S = 9.0


def mediamtx_config(api_password: str) -> str:
    """MediaMTX 1.20 configuration of the QNAP image."""

    return f"""\
logLevel: warn
logStructured: yes
authMethod: internal
authInternalUsers:
  - user: any
    pass:
    ips: {LOOPBACK}
    permissions:
      - action: publish
      - action: read
      - action: playback
  - user: {API_USER}
    pass: {api_password}
    ips: {LOOPBACK}
    permissions:
      - action: api
api: yes
apiAddress: 127.0.0.1:{API_PORT}
metrics: no
pprof: no
playback: no
rtsp: yes
rtspTransports: [tcp]
rtspEncryption: "no"
rtspAddress: 127.0.0.1:{RTSP_PORT}
rtmp: no
hls: yes
hlsAddress: 127.0.0.1:{HLS_PORT}
hlsAlwaysRemux: yes
hlsVariant: fmp4
hlsSegmentCount: 4
hlsSegmentDuration: 1s
webrtc: no
srt: no
moq: no
paths: {{}}
"""


def write_config(path: Path, api_password: str) -> None:
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
        handle.write(mediamtx_config(api_password))


class MediaMtxSupervisor:
    def __init__(
        self,
        binary: str = MEDIAMTX,
        config: Path = CONFIG_PATH,
        on_unexpected_exit: object = None,
    ):
        self.binary = binary
        self.config = config
        self._on_unexpected_exit = on_unexpected_exit or _stop_this_process
        self._process: subprocess.Popen[bytes] | None = None
        self._stopping = threading.Event()
        self._thread = threading.Thread(target=self._run, name="mediamtx", daemon=True)

    def start(self) -> None:
        # MTX_* variables would override the generated configuration
        self._env = {key: value for key, value in os.environ.items() if not key.startswith("MTX_")}
        self._thread.start()

    def _run(self) -> None:
        try:
            # fixed binary from the image (or MEDIAMTX_BINARY), no shell
            self._process = subprocess.Popen(  # noqa: S603
                [self.binary, str(self.config)], stdin=subprocess.DEVNULL, env=self._env
            )
        except OSError as exc:
            print(f"qnap: cannot start MediaMTX: {exc}", file=sys.stderr, flush=True)
            if not self._stopping.is_set():
                self._on_unexpected_exit()  # type: ignore[operator]
            return
        code = self._process.wait()
        if not self._stopping.is_set():
            print(
                f"qnap: MediaMTX exited with {code}; stopping the container for a clean restart",
                file=sys.stderr,
                flush=True,
            )
            self._on_unexpected_exit()  # type: ignore[operator]

    def wait_for_api(self, url: str, password: str, timeout: float = API_WAIT_S) -> bool:
        token = base64.b64encode(f"{API_USER}:{password}".encode()).decode()
        request = urllib.request.Request(  # noqa: S310 - fixed local URL
            f"{url}/v3/paths/list", headers={"Authorization": f"Basic {token}"}
        )
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self._process is not None and self._process.poll() is not None:
                return False
            try:
                with urllib.request.urlopen(request, timeout=1) as response:  # noqa: S310
                    response.read()
                return True
            except OSError:
                time.sleep(0.3)
        return False

    def stop(self) -> None:
        self._stopping.set()
        process = self._process
        if process is not None and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()


class HubSupervisor:
    """Keeps the Domofon hub (`node src/main.js`) running while the app runs."""

    def __init__(
        self,
        config: Path,
        node: str = NODE,
        hub_dir: Path = HUB_DIR,
        performance_file: Path | None = None,
    ):
        self.config = config
        self.performance_file = performance_file
        self.node = node
        self.hub_dir = hub_dir
        self.starts = 0
        self._process: subprocess.Popen[bytes] | None = None
        self._stopping = threading.Event()
        # a start and a stop never interleave: stop() either sees the new process or
        # the loop sees the stop before it starts one
        self._lock = threading.Lock()
        # Node reacts to the first SIGTERM with its graceful stop and to a second one by
        # dying at once: each process gets it once
        self._signalled: subprocess.Popen[bytes] | None = None
        self._thread = threading.Thread(target=self._run, name="domofon-hub", daemon=True)

    def environment(self) -> dict[str, str]:
        # nothing of the app's own settings (MediaMTX API password, tokens) reaches the hub
        env = {key: os.environ[key] for key in HUB_ENV_KEYS if key in os.environ}
        env["DOMOFON_CONFIG"] = str(self.config)
        if self.performance_file is not None:
            # the panel's ECO/FAST switch: the hub's own mosaic follows it (performance.py)
            env["DOMOFON_PERFORMANCE_FILE"] = str(self.performance_file)
        env["NODE_ENV"] = "production"
        return env

    def start(self) -> None:
        self._thread.start()

    @staticmethod
    def restart_delay(code: int, ran_s: float, failures: int) -> float:
        if code == 0 and ran_s >= 2:
            return 1.0  # the hub's own restart: saved configuration or admin restart
        return float(min(60, 2 ** max(1, failures)))

    def _run(self) -> None:
        failures = 0
        while not self._stopping.is_set():
            started = time.monotonic()
            try:
                with self._lock:
                    if self._stopping.is_set():
                        return
                    # fixed node binary and script from the image, no shell
                    process = subprocess.Popen(  # noqa: S603
                        [self.node, "src/main.js"],
                        cwd=self.hub_dir,
                        env=self.environment(),
                        stdin=subprocess.DEVNULL,
                    )
                    self._process = process
                    self.starts += 1
                code = process.wait()
            except OSError as exc:
                print(f"qnap: cannot start the Domofon hub: {exc}", file=sys.stderr, flush=True)
                code = -1
            if self._stopping.is_set():
                return
            ran = time.monotonic() - started
            failures = 0 if ran >= 60 else failures + 1
            delay = self.restart_delay(code, ran, failures)
            print(
                f"qnap: the Domofon hub exited with {code}; starting it again in {delay:.0f} s",
                file=sys.stderr,
                flush=True,
            )
            self._stopping.wait(delay)

    def begin_stop(self) -> None:
        """Asks the hub to stop (SIGTERM, its graceful stop) without waiting."""

        with self._lock:
            self._stopping.set()
            process = self._process
            if process is None or process is self._signalled or process.poll() is not None:
                return
            self._signalled = process
        process.terminate()

    def stop(self) -> None:
        self.begin_stop()
        process = self._process
        if process is not None:
            try:
                process.wait(timeout=HUB_STOP_S)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        self._thread.join(timeout=1)


def hub_config_path(value: str | None) -> Path | None:
    """The hub's configuration (DOMOFON_CONFIG, an absolute path) when it exists."""

    if not value:
        return None
    config = Path(value)
    if not config.is_absolute() or not _exists(config):
        print(
            "qnap: no Domofon hub configuration in the data volume; the wicket hub does not run",
            file=sys.stderr,
            flush=True,
        )
        return None
    return config


def _stop_this_process() -> None:
    os.kill(os.getpid(), signal.SIGTERM)


def _exists(path: Path) -> bool:
    try:
        return path.is_file()
    except OSError:
        return False


def _exit_on_sigterm(_signum: int, _frame: object) -> None:
    # uvicorn keeps this handler and calls it again after its own graceful shutdown;
    # SystemExit (unlike the default action) lets main() stop the hub and MediaMTX
    raise SystemExit(0)


def main() -> None:
    signal.signal(signal.SIGTERM, _exit_on_sigterm)
    password = secrets.token_urlsafe(24)
    write_config(CONFIG_PATH, password)
    # the app reaches the API with the per-start user; httpx sends it as Basic auth
    os.environ["MEDIAMTX_API_URL"] = f"http://{API_USER}:{password}@127.0.0.1:{API_PORT}"
    os.environ["MEDIAMTX_HLS_URL"] = f"http://127.0.0.1:{HLS_PORT}"
    os.environ["MEDIAMTX_RTSP_URL"] = f"rtsp://127.0.0.1:{RTSP_PORT}"
    # the hub runs in this container; a default here, not an image ENV, so a value
    # set in the application YAML survives the updater's recreate (see updater.create_body)
    os.environ.setdefault("DOMOFON_HUB_URL", "http://127.0.0.1:8090")
    os.environ.setdefault("HUB_FOLLOWS_PERFORMANCE", "true")
    configure_logging()
    settings = get_settings()
    # before the hub starts: the bundle may carry the hub's configuration and state
    imported = import_data_bundle(settings.data_dir, settings.import_dir)
    if imported:
        print(f"qnap: imported {', '.join(imported)}", file=sys.stderr, flush=True)
    elif settings.import_dir is not None and _exists(settings.import_dir / BUNDLE_NAME):
        print(
            f"qnap: {BUNDLE_NAME} is present but nothing was imported (the data volume already"
            " has this data, or the file is incomplete: see data_import entries)",
            file=sys.stderr,
            flush=True,
        )
    supervisor = MediaMtxSupervisor()
    hub: HubSupervisor | None = None
    try:
        supervisor.start()
        if not supervisor.wait_for_api(f"http://127.0.0.1:{API_PORT}", password):
            print(
                "qnap: MediaMTX API not ready yet, starting the app anyway",
                file=sys.stderr,
                flush=True,
            )
        hub_config = hub_config_path(os.environ.get("DOMOFON_CONFIG"))
        if hub_config is not None:
            # assigned before it starts: a SIGTERM from here on reaches it in the finally
            hub = HubSupervisor(hub_config, performance_file=settings.performance_path)
            hub.start()
        serve_main()
    finally:
        # a second SIGTERM must not cut the stop short; docker kills after the grace period
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        if hub is not None:
            hub.begin_stop()  # the hub stops while MediaMTX stops
        supervisor.stop()
        if hub is not None:
            hub.stop()


if __name__ == "__main__":
    main()
