from __future__ import annotations

import asyncio
import ipaddress
import socket
from urllib.parse import quote

from .models import CameraRecord
from .settings import Settings


class CameraNetworkError(ValueError):
    pass


def _allowed_networks(
    settings: Settings,
) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    return tuple(
        ipaddress.ip_network(item.strip(), strict=False)
        for item in settings.camera_allowed_networks.split(",")
        if item.strip()
    )


def _is_allowed_address(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
    settings: Settings,
) -> bool:
    if (
        address.is_unspecified
        or address.is_multicast
        or address.is_loopback
        or address.is_link_local
        or address.is_reserved
    ):
        return False
    if settings.allow_public_camera_hosts:
        return True
    return any(
        address.version == network.version and address in network
        for network in _allowed_networks(settings)
    )


async def resolve_camera_destination(host: str, settings: Settings) -> str:
    """Resolve once and return the vetted IP used by MediaMTX.

    Supplying the resolved address to the gateway prevents a hostname from
    changing to a forbidden destination between validation and RTSP connect.
    """

    normalized_host = host.strip("[]")
    try:
        literal = ipaddress.ip_address(normalized_host)
    except ValueError as parse_error:
        if not settings.allow_public_camera_hosts and not host.lower().endswith(
            (".local", ".lan", ".home", ".internal")
        ):
            raise CameraNetworkError(
                "Domyślnie dozwolone są prywatne adresy IP oraz lokalne nazwy hostów"
            ) from parse_error
        loop = asyncio.get_running_loop()
        try:
            infos = await loop.run_in_executor(
                None,
                lambda: socket.getaddrinfo(normalized_host, None, type=socket.SOCK_STREAM),
            )
        except socket.gaierror as exc:
            raise CameraNetworkError("Nie można rozwiązać nazwy hosta kamery") from exc
        addresses = {ipaddress.ip_address(item[4][0]) for item in infos}
        if not addresses or any(
            not _is_allowed_address(address, settings) for address in addresses
        ):
            raise CameraNetworkError(
                "Host kamery rozwiązuje się do niedozwolonego adresu"
            ) from parse_error
        return str(sorted(addresses, key=lambda item: (item.version, int(item)))[0])
    if not _is_allowed_address(literal, settings):
        raise CameraNetworkError("Adres kamery jest poza dozwoloną siecią")
    return str(literal)


async def validate_camera_destination(host: str, settings: Settings) -> None:
    await resolve_camera_destination(host, settings)


def build_rtsp_url(
    camera: CameraRecord,
    *,
    resolved_host: str | None = None,
    relay_host: str | None = None,
    relay_port: int | None = None,
) -> str:
    username = quote(camera.username, safe="")
    password = quote(camera.password, safe="")
    host = relay_host or resolved_host or camera.host
    port = relay_port if relay_host is not None and relay_port is not None else camera.rtsp_port
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    path = camera.rtsp_path.format(
        channel=camera.channel,
        subtype=camera.stream_profile.subtype,
    )
    return f"rtsp://{username}:{password}@{host}:{port}{path}"


def redact_url(value: str) -> str:
    if "://" not in value or "@" not in value:
        return value
    prefix, rest = value.split("://", 1)
    return f"{prefix}://***:***@{rest.rsplit('@', 1)[-1]}"
