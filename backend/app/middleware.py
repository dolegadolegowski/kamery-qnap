from __future__ import annotations

import ipaddress
import logging
import time
from uuid import uuid4

from starlette.datastructures import MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

logger = logging.getLogger(__name__)


# Home-network ranges, listed explicitly: ipaddress's is_private also covers
# documentation and benchmarking ranges (203.0.113.0/24, 198.18.0.0/15, ...).
LAN_NETWORKS = tuple(
    ipaddress.ip_network(network)
    for network in (
        "10.0.0.0/8",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "::1/128",
        "fc00::/7",
        "fe80::/10",
    )
)


def is_lan_address(host: str | None) -> bool:
    """True for an address of the home network: RFC 1918, loopback, link-local, ULA."""

    if not host:
        return False
    try:
        address = ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    return any(address in network for network in LAN_NETWORKS)


def client_host(scope: Scope) -> str | None:
    client = scope.get("client")
    return client[0] if client else None


LOCAL_NAME_SUFFIXES = (".local", ".lan", ".home", ".internal", ".localhost")
UNSAFE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})


def _host_name(value: str) -> str:
    """Host header or Origin netloc without the port; IPv6 brackets removed."""

    value = value.strip().casefold()
    if value.startswith("["):
        return value[1:].split("]", 1)[0]
    return value.rsplit(":", 1)[0] if value.count(":") == 1 else value


def is_local_host_name(host: str, allowed: frozenset[str] = frozenset()) -> bool:
    """A name a home-network client may use for this service (DNS rebinding guard)."""

    name = _host_name(host).rstrip(".")
    if not name:
        return False
    if name in allowed or name == "localhost" or name.endswith(LOCAL_NAME_SUFFIXES):
        return True
    try:
        ipaddress.ip_address(name.split("%", 1)[0])
    except ValueError:
        return "." not in name  # a single-label name such as the NAS's own name
    return is_lan_address(name)


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope.get("headers") or ():
        if key == name:
            return bytes(value).decode("latin-1")
    return None


class LanOnlyMiddleware:
    """Standalone QNAP image (LAN_ONLY): only the home network, only for itself.

    The web UI has no login there and TVs watch (and open the wicket) without
    pairing, so before any route runs:
    - the client address must be on the home network;
    - the Host header must be a home-network address or a local name, so a page
      of a foreign domain that re-resolves to the NAS (DNS rebinding) is refused;
    - a state-changing request sent by a browser from another site (Origin not
      this host, or Sec-Fetch-Site cross-site/same-site) is refused, so a web
      page open on a phone in the house cannot open the wicket or change
      settings. The TV apps send neither header.
    """

    def __init__(self, app: ASGIApp, allowed_hosts: frozenset[str] = frozenset()):
        self.app = app
        self.allowed_hosts = frozenset(_host_name(item) for item in allowed_hosts if item)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] in {"http", "websocket"}:
            reason = self._refusal(scope)
            if reason is not None:
                if scope["type"] == "http":
                    await send(
                        {
                            "type": "http.response.start",
                            "status": 403,
                            "headers": [(b"content-type", b"application/json")],
                        }
                    )
                    body = f'{{"error":"{reason}"}}'.encode()
                    await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)

    def _refusal(self, scope: Scope) -> str | None:
        if not is_lan_address(client_host(scope)):
            return "lan-only"
        host = _header(scope, b"host")
        if host is None or not is_local_host_name(host, self.allowed_hosts):
            return "host-not-allowed"
        method = scope.get("method", "GET").upper()
        if scope["type"] == "websocket" or method in UNSAFE_METHODS:
            fetch_site = (_header(scope, b"sec-fetch-site") or "").strip().casefold()
            if fetch_site in {"cross-site", "same-site"}:
                return "cross-site"
            origin = _header(scope, b"origin")
            if origin is not None:
                netloc = origin.strip().casefold().split("://", 1)[-1].split("/", 1)[0]
                if origin.strip().casefold() == "null" or netloc != host.strip().casefold():
                    return "cross-site"
        return None


class BasePathMiddleware:
    """Accept routed requests with BASE_PATH and direct container requests."""

    def __init__(self, app: ASGIApp, base_path: str):
        self.app = app
        self.base_path = base_path.rstrip("/")

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] in {"http", "websocket"}:
            path = scope.get("path", "")
            if path == self.base_path:
                scope = dict(scope)
                scope["path"] = "/"
                scope["root_path"] = self.base_path
            elif path.startswith(self.base_path + "/"):
                scope = dict(scope)
                scope["path"] = path[len(self.base_path) :] or "/"
                scope["root_path"] = self.base_path
        await self.app(scope, receive, send)


class TvPortMiddleware:
    """Keep the TV listener and the Portal listener apart.

    Requests that arrived on the TV port may only use /tv/...; the Portal port
    (and the Portal route, BASE_PATH + tv/...) never serves /tv/... .
    """

    def __init__(self, app: ASGIApp, tv_port: int, base_path: str):
        self.app = app
        self.tv_port = tv_port
        self.base_tv = base_path.rstrip("/") + "/tv"

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] in {"http", "websocket"}:
            path = scope.get("path", "")
            server = scope.get("server") or (None, None)
            on_tv_port = server[1] == self.tv_port
            is_tv_path = path == "/tv" or path.startswith("/tv/")
            via_base = path == self.base_tv or path.startswith(self.base_tv + "/")
            if on_tv_port != is_tv_path or (not on_tv_port and via_base):
                if scope["type"] == "http":
                    await send(
                        {
                            "type": "http.response.start",
                            "status": 404,
                            "headers": [(b"content-type", b"application/json")],
                        }
                    )
                    await send({"type": "http.response.body", "body": b'{"error":"not-found"}'})
                return
        await self.app(scope, receive, send)


class RequestContextMiddleware:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = dict(scope.get("headers", []))
        raw_request_id = headers.get(b"x-request-id", b"").decode("ascii", "ignore")
        request_id = raw_request_id[:128] if raw_request_id else uuid4().hex
        started = time.perf_counter()
        status_code = 500

        async def send_with_context(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = int(message["status"])
                response_headers = MutableHeaders(scope=message)
                response_headers["X-Request-ID"] = request_id
                response_headers["X-Content-Type-Options"] = "nosniff"
                response_headers["Referrer-Policy"] = "same-origin"
                response_headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
            await send(message)

        try:
            await self.app(scope, receive, send_with_context)
        finally:
            duration_ms = round((time.perf_counter() - started) * 1000, 2)
            logger.info(
                "request_completed",
                extra={
                    "event": "http.request",
                    "requestId": request_id,
                    "method": scope.get("method"),
                    "path": scope.get("path"),
                    "status": status_code,
                    "durationMs": duration_ms,
                },
            )
