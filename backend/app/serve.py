"""Process entry point (Dockerfile CMD): one uvicorn server, one event loop,
two listening sockets — MAIN_LISTEN_PORT (8080) for the Portal route (web UI,
Portal JWT) and TV_LISTEN_PORT (8081) for the TV gateway (/tv/* only, device
tokens, or the home LAN without a token when TV_OPEN_LAN is on).
TvPortMiddleware keeps the two path spaces apart.
"""

from __future__ import annotations

import socket

import uvicorn

from .settings import get_settings


def _bind(port: int) -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("0.0.0.0", port))  # noqa: S104 - container-internal listeners
    sock.set_inheritable(True)
    return sock


def main() -> None:
    settings = get_settings()
    if settings.tv_listen_port == settings.main_listen_port:
        raise SystemExit("TV_LISTEN_PORT must differ from MAIN_LISTEN_PORT")
    config = uvicorn.Config(
        "backend.app.main:app",
        workers=1,
        proxy_headers=True,
        # "*" behind the Portal proxy; the QNAP image has no proxy and trusts only
        # 127.0.0.1, so a LAN client cannot claim another address in X-Forwarded-For
        forwarded_allow_ips=settings.forwarded_allow_ips,
        # TVs keep SSE streams open: do not wait for them forever on shutdown
        timeout_graceful_shutdown=5,
    )
    server = uvicorn.Server(config)
    server.run(sockets=[_bind(settings.main_listen_port), _bind(settings.tv_listen_port)])


if __name__ == "__main__":
    main()
