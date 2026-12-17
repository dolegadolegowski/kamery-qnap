#!/usr/bin/env python3
"""macOS host helper for Portal-managed RTSP services.

The Portal intentionally keeps package networks internal.  This helper runs on
the host (LaunchAgent, system Python 3.9 — keep it standard-library only and
3.9-compatible) and:

* exposes a loopback-only TCP relay from Docker Desktop to the NVR (RTSP);
* attaches the service containers (MediaMTX and the app) to one dedicated,
  non-internal Docker network after every container recreation; the app gets
  the alias ``imou-camera-viewer-app`` there and can reach the Domofon hub at
  host.docker.internal;
* runs the TV gateway container (a TCP relay from a LAN port, default 8091, to
  the app's TV-only listener) from the app's own image, and announces it over
  mDNS as ``_imoucam._tcp`` so TVs find it without configuration.

It never reads camera credentials, tokens or camera configuration.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import ipaddress
import json
import logging
import re
import socket
import subprocess
import time
from collections.abc import Sequence

LOGGER = logging.getLogger("imou-runtime-helper")
CONTAINER_ID_RE = re.compile(r"^[a-f0-9]{12,64}$")
IMAGE_ID_RE = re.compile(r"^sha256:[a-f0-9]{64}$")
SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$")
MDNS_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,40}$")
NETWORK_LABELS = ("portal.purpose=camera-egress", "portal.service=imou-camera-viewer")
NETWORK_SUBNET = "172.27.0.0/16"
APP_ALIAS = "imou-camera-viewer-app"
GATEWAY_NAME = "imou-camera-viewer-tv-gateway"
GATEWAY_LABEL = "pl.imou-camera-viewer.tv-gateway"
GATEWAY_ROLE_LABEL = "pl.imou-camera-viewer.role=tv-gateway"
GATEWAY_INTERNAL_PORT = 8091
APP_TV_PORT = 8081
MDNS_SERVICE = "_imoucam._tcp"
WARN_REPEAT_SECONDS = 600.0


class WarningGate:
    """Log a warning when it changes, and the same one at most every 10 minutes."""

    def __init__(self, repeat_seconds: float = WARN_REPEAT_SECONDS) -> None:
        self.repeat_seconds = repeat_seconds
        self._last: dict[str, tuple[str, float]] = {}

    def warn(self, key: str, message: str) -> bool:
        now = time.monotonic()
        previous = self._last.get(key)
        if (
            previous is not None
            and previous[0] == message
            and now - previous[1] < self.repeat_seconds
        ):
            return False
        self._last[key] = (message, now)
        LOGGER.warning(message)
        return True

    def clear(self, key: str, message: str | None = None) -> None:
        if self._last.pop(key, None) is not None and message:
            LOGGER.info(message)


def validate_target_host(value: str) -> str:
    """Accept an IP or a conservative DNS hostname, never a URL."""

    candidate = value.strip().strip("[]")
    if not candidate or len(candidate) > 253:
        raise argparse.ArgumentTypeError("target host is empty or too long")
    try:
        ipaddress.ip_address(candidate)
    except ValueError:
        labels = candidate.rstrip(".").split(".")
        if any(
            not label
            or len(label) > 63
            or not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?", label)
            for label in labels
        ):
            raise argparse.ArgumentTypeError("target host is not a safe hostname") from None
    return candidate


def validate_name(value: str) -> str:
    if not SAFE_NAME_RE.fullmatch(value):
        raise argparse.ArgumentTypeError("Docker name contains unsupported characters")
    return value


def validate_mdns_name(value: str) -> str:
    if not MDNS_NAME_RE.fullmatch(value):
        raise argparse.ArgumentTypeError("mDNS name contains unsupported characters")
    return value


def run_docker(
    docker_cli: str,
    arguments: Sequence[str],
    *,
    timeout: float = 10.0,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603 - argv is validated and never interpreted by a shell
        [docker_cli, *arguments],
        check=False,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def _service_containers(docker_cli: str, project: str, service: str) -> list[str]:
    listed = run_docker(
        docker_cli,
        [
            "ps",
            "--filter",
            f"label=com.docker.compose.project={project}",
            "--filter",
            f"label=com.docker.compose.service={service}",
            "--format",
            "{{.ID}}",
        ],
    )
    if listed.returncode != 0:
        raise RuntimeError("cannot list service containers")
    return [
        item.strip()
        for item in listed.stdout.splitlines()
        if CONTAINER_ID_RE.fullmatch(item.strip())
    ]


def _ensure_network(docker_cli: str, network: str) -> None:
    if run_docker(docker_cli, ["network", "inspect", network]).returncode == 0:
        return
    labels: list[str] = []
    for label in NETWORK_LABELS:
        labels += ["--label", label]
    created = run_docker(
        docker_cli,
        ["network", "create", "--driver", "bridge", *labels, "--subnet", NETWORK_SUBNET, network],
    )
    if created.returncode != 0:  # e.g. the subnet is taken: let Docker pick one
        created = run_docker(
            docker_cli, ["network", "create", "--driver", "bridge", *labels, network]
        )
    if created.returncode != 0:
        raise RuntimeError("cannot create the dedicated Docker egress network")


def ensure_egress_network(
    *,
    docker_cli: str,
    network: str,
    project: str,
    service: str,
    alias: str | None = None,
) -> bool:
    """Attach the containers of one compose service to the dedicated bridge network.

    Returns True when at least one new attachment was made.  Docker output is
    deliberately not logged because it is not needed for operation.
    """

    _ensure_network(docker_cli, network)
    attached = False
    for container_id in _service_containers(docker_cli, project, service):
        inspected = run_docker(
            docker_cli,
            ["inspect", "--format", "{{json .NetworkSettings.Networks}}", container_id],
        )
        if inspected.returncode != 0:
            continue
        try:
            networks = json.loads(inspected.stdout)
        except json.JSONDecodeError:
            continue
        if isinstance(networks, dict) and network in networks:
            continue
        command = ["network", "connect"]
        if alias:
            command += ["--alias", alias]
        connected = run_docker(docker_cli, [*command, network, container_id])
        if connected.returncode == 0:
            attached = True
    return attached


def _app_image(docker_cli: str, project: str, app_service: str) -> tuple[str | None, bool]:
    """(image id of the running app container, does that image carry the TV gateway)."""

    containers = _service_containers(docker_cli, project, app_service)
    if not containers:
        return None, False
    inspected = run_docker(
        docker_cli,
        [
            "inspect",
            "--format",
            '{{.Image}}|{{index .Config.Labels "' + GATEWAY_LABEL + '"}}',
            containers[0],
        ],
    )
    if inspected.returncode != 0:
        return None, False
    image, _, label = inspected.stdout.strip().partition("|")
    if not IMAGE_ID_RE.fullmatch(image):
        return None, False
    return image, label.strip() == "1"


def _gateway_state(docker_cli: str) -> tuple[str | None, bool]:
    inspected = run_docker(
        docker_cli,
        ["inspect", "--format", "{{.Image}}|{{.State.Running}}", GATEWAY_NAME],
    )
    if inspected.returncode != 0:
        return None, False
    image, _, running = inspected.stdout.strip().partition("|")
    return image or None, running.strip() == "true"


def gateway_run_arguments(image: str, network: str, tv_port: int) -> list[str]:
    return [
        "run",
        "--detach",
        "--name",
        GATEWAY_NAME,
        "--label",
        GATEWAY_ROLE_LABEL,
        "--restart",
        "unless-stopped",
        "--read-only",
        # the app image's HEALTHCHECK probes port 8080, which the relay does not serve
        "--no-healthcheck",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        "10001:10001",
        "--memory",
        "64m",
        "--pids-limit",
        "64",
        "--env",
        "PYTHONDONTWRITEBYTECODE=1",
        "--network",
        network,
        "--publish",
        f"0.0.0.0:{tv_port}:{GATEWAY_INTERNAL_PORT}",
        "--entrypoint",
        "python",
        image,
        "-m",
        "backend.app.tv_gateway",
        "--listen",
        f"0.0.0.0:{GATEWAY_INTERNAL_PORT}",
        "--upstream",
        f"{APP_ALIAS}:{APP_TV_PORT}",
    ]


def ensure_tv_gateway(
    *,
    docker_cli: str,
    network: str,
    project: str,
    app_service: str,
    tv_port: int,
    enabled: bool = True,
) -> str:
    """Keep the gateway container in line with the app image.

    Returns "running", "started", "waiting" (no app container yet), "unsupported"
    (app image without the gateway) or "disabled".
    """

    current_image, running = _gateway_state(docker_cli)
    if not enabled:
        if current_image is not None:
            run_docker(docker_cli, ["rm", "--force", GATEWAY_NAME])
        return "disabled"
    image, supported = _app_image(docker_cli, project, app_service)
    if image is None:
        # the app is being recreated (Portal update): leave the gateway alone
        return "running" if running else "waiting"
    if not supported:
        if current_image is not None:
            run_docker(docker_cli, ["rm", "--force", GATEWAY_NAME])
        return "unsupported"
    if current_image == image and running:
        return "running"
    if current_image is not None:
        run_docker(docker_cli, ["rm", "--force", GATEWAY_NAME])
    started = run_docker(docker_cli, gateway_run_arguments(image, network, tv_port), timeout=30.0)
    if started.returncode != 0:
        raise RuntimeError("cannot start the TV gateway container")
    return "started"


class MdnsAdvertiser:
    """Supervises `dns-sd -R` while the TV gateway runs."""

    def __init__(self, name: str, port: int, dns_sd: str = "/usr/bin/dns-sd") -> None:
        self.name = name
        self.port = port
        self.dns_sd = dns_sd
        self._process: asyncio.subprocess.Process | None = None

    @property
    def running(self) -> bool:
        return self._process is not None and self._process.returncode is None

    def argv(self) -> list[str]:
        return [
            self.dns_sd,
            "-R",
            self.name,
            MDNS_SERVICE,
            "local",
            str(self.port),
            "v=1",
            "api=1",
            "path=/tv",
        ]

    async def ensure(self, wanted: bool) -> None:
        if wanted and not self.running:
            self._process = await asyncio.create_subprocess_exec(
                *self.argv(),
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            LOGGER.info("TV gateway announced over mDNS")
        elif not wanted and self.running:
            await self.stop()

    async def stop(self) -> None:
        process = self._process
        self._process = None
        if process is None or process.returncode is not None:
            return
        with contextlib.suppress(ProcessLookupError):
            process.terminate()
        try:
            await asyncio.wait_for(process.wait(), timeout=3.0)
        except asyncio.TimeoutError:
            with contextlib.suppress(ProcessLookupError):
                process.kill()


async def copy_stream(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
) -> None:
    try:
        while True:
            data = await reader.read(64 * 1024)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except (ConnectionError, asyncio.CancelledError):
        pass
    finally:
        writer.close()
        with contextlib.suppress(ConnectionError):
            await writer.wait_closed()


async def relay_connection(
    client_reader: asyncio.StreamReader,
    client_writer: asyncio.StreamWriter,
    *,
    target_host: str,
    target_port: int,
) -> None:
    try:
        target_reader, target_writer = await asyncio.wait_for(
            asyncio.open_connection(target_host, target_port),
            timeout=10.0,
        )
    except (asyncio.TimeoutError, TimeoutError, OSError):
        # asyncio.TimeoutError is not the builtin TimeoutError before Python 3.11
        client_writer.close()
        with contextlib.suppress(ConnectionError):
            await client_writer.wait_closed()
        return

    client_to_target = asyncio.create_task(copy_stream(client_reader, target_writer))
    target_to_client = asyncio.create_task(copy_stream(target_reader, client_writer))
    done, pending = await asyncio.wait(
        {client_to_target, target_to_client},
        return_when=asyncio.FIRST_COMPLETED,
    )
    for task in pending:
        task.cancel()
    await asyncio.gather(*done, *pending, return_exceptions=True)


async def reconcile_once(
    args: argparse.Namespace, gate: WarningGate, mdns: MdnsAdvertiser | None
) -> None:
    try:
        for service in args.service:
            attached = await asyncio.to_thread(
                ensure_egress_network,
                docker_cli=args.docker_cli,
                network=args.network,
                project=args.project,
                service=service,
                alias=APP_ALIAS if service == args.app_service else None,
            )
            if attached:
                LOGGER.info("Service %s attached to the dedicated egress network", service)
        gate.clear("docker", "Docker network reconciliation works again")
    except (OSError, RuntimeError, subprocess.SubprocessError):
        gate.warn("docker", "Docker network reconciliation is temporarily unavailable")
        return
    gateway = "disabled"
    try:
        gateway = await asyncio.to_thread(
            ensure_tv_gateway,
            docker_cli=args.docker_cli,
            network=args.network,
            project=args.project,
            app_service=args.app_service,
            tv_port=args.tv_port,
            enabled=not args.no_tv_gateway,
        )
        if gateway == "started":
            LOGGER.info("TV gateway container started on port %s", args.tv_port)
        gate.clear("gateway")
    except (OSError, RuntimeError, subprocess.SubprocessError):
        gate.warn("gateway", "TV gateway container cannot be started")
    if mdns is not None:
        try:
            await mdns.ensure(gateway in ("running", "started"))
        except OSError:
            gate.warn("mdns", "mDNS announcement (dns-sd) is unavailable")


async def reconcile_loop(args: argparse.Namespace) -> None:
    gate = WarningGate()
    mdns = None if args.no_tv_gateway else MdnsAdvertiser(args.mdns_name, args.tv_port)
    try:
        while True:
            await reconcile_once(args, gate, mdns)
            await asyncio.sleep(args.reconcile_seconds)
    finally:
        if mdns is not None:
            await mdns.stop()


async def run(args: argparse.Namespace) -> None:
    server = await asyncio.start_server(
        lambda reader, writer: relay_connection(
            reader,
            writer,
            target_host=args.target_host,
            target_port=args.target_port,
        ),
        host=args.listen_host,
        port=args.listen_port,
        family=socket.AF_INET,
        backlog=64,
    )
    LOGGER.info("Loopback RTSP relay is ready")
    reconcile_task = asyncio.create_task(reconcile_loop(args))
    try:
        async with server:
            await server.serve_forever()
    finally:
        reconcile_task.cancel()
        await asyncio.gather(reconcile_task, return_exceptions=True)


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("--target-host", required=True, type=validate_target_host)
    result.add_argument("--target-port", type=int, default=554, choices=range(1, 65536))
    result.add_argument("--listen-host", default="127.0.0.1", choices=("127.0.0.1",))
    result.add_argument("--listen-port", type=int, default=18554, choices=range(1024, 65536))
    result.add_argument("--docker-cli", default="/usr/local/bin/docker")
    result.add_argument("--network", default="imou-camera-egress", type=validate_name)
    result.add_argument(
        "--project", default="portal-service-imou-camera-viewer", type=validate_name
    )
    result.add_argument(
        "--service",
        action="append",
        type=validate_name,
        help="compose service to attach (repeatable; default: mediamtx and the app service)",
    )
    result.add_argument("--app-service", default="app", type=validate_name)
    result.add_argument("--tv-port", type=int, default=8091, choices=range(1024, 65536))
    result.add_argument("--no-tv-gateway", action="store_true")
    result.add_argument("--mdns-name", default="Kamery", type=validate_mdns_name)
    result.add_argument("--reconcile-seconds", type=int, default=5, choices=range(2, 301))
    return result


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    arguments = parser().parse_args(argv)
    if not arguments.service:
        arguments.service = ["mediamtx", arguments.app_service]
    return arguments


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    arguments = parse_args()
    try:
        asyncio.run(run(arguments))
    except KeyboardInterrupt:
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
