"""TV gateway: a plain TCP relay from a Docker-published LAN port to the app's
TV-only listener. It runs as its own container (same image, started by the
macOS runtime helper), because the Portal forbids published ports in the
package compose and its proxy requires a browser session.

    python -m backend.app.tv_gateway --listen 0.0.0.0:8091 --upstream imou-camera-viewer-app:8081

Standard library only: it must not import the FastAPI app.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import logging
import signal
import sys
import time

CONNECT_TIMEOUT_S = 5.0
IDLE_TIMEOUT_S = 600.0
MAX_CONNECTIONS = 64
CHUNK = 64 * 1024
WARN_EVERY_S = 60.0

logger = logging.getLogger("tv_gateway")


def split_address(value: str) -> tuple[str, int]:
    host, sep, port = value.rpartition(":")
    if not sep or not host or not port.isdigit() or not 0 < int(port) < 65536:
        raise argparse.ArgumentTypeError(f"oczekiwano host:port, otrzymano {value!r}")
    return host.strip("[]"), int(port)


class Relay:
    def __init__(self, upstream: tuple[str, int], max_connections: int = MAX_CONNECTIONS):
        self.upstream = upstream
        self._slots = asyncio.Semaphore(max_connections)
        self._last_warning = 0.0
        self.active = 0

    def _warn(self, message: str) -> None:
        now = time.monotonic()
        if now - self._last_warning >= WARN_EVERY_S:
            self._last_warning = now
            logger.warning(message)

    async def handle(
        self, client_reader: asyncio.StreamReader, client_writer: asyncio.StreamWriter
    ) -> None:
        if self._slots.locked():
            client_writer.close()
            return
        async with self._slots:
            self.active += 1
            try:
                try:
                    upstream_reader, upstream_writer = await asyncio.wait_for(
                        asyncio.open_connection(*self.upstream), timeout=CONNECT_TIMEOUT_S
                    )
                except (TimeoutError, OSError) as exc:
                    self._warn(
                        f"brak połączenia z aplikacją {self.upstream}: {exc.__class__.__name__}"
                    )
                    return
                await asyncio.gather(
                    self._pipe(client_reader, upstream_writer),
                    self._pipe(upstream_reader, client_writer),
                )
            finally:
                self.active -= 1
                with contextlib.suppress(Exception):
                    client_writer.close()

    async def _pipe(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            while True:
                data = await asyncio.wait_for(reader.read(CHUNK), timeout=IDLE_TIMEOUT_S)
                if not data:
                    break
                writer.write(data)
                await writer.drain()
        except (TimeoutError, OSError, asyncio.IncompleteReadError):
            pass
        finally:
            with contextlib.suppress(Exception):
                if writer.can_write_eof():
                    writer.write_eof()
            with contextlib.suppress(Exception):
                writer.close()


async def serve(listen: tuple[str, int], upstream: tuple[str, int]) -> None:
    relay = Relay(upstream)
    server = await asyncio.start_server(relay.handle, listen[0], listen[1])
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGTERM, signal.SIGINT):
        with contextlib.suppress(NotImplementedError):
            loop.add_signal_handler(signum, stop.set)
    logger.info("tv gateway %s:%s -> %s:%s", *listen, *upstream)
    async with server:
        await stop.wait()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Brama TV: przekaźnik TCP do aplikacji")
    parser.add_argument("--listen", type=split_address, default=("0.0.0.0", 8091))  # noqa: S104
    parser.add_argument("--upstream", type=split_address, default=("imou-camera-viewer-app", 8081))
    args = parser.parse_args(argv)
    logging.basicConfig(
        level=logging.INFO, stream=sys.stderr, format="%(asctime)s %(levelname)s %(message)s"
    )
    asyncio.run(serve(args.listen, args.upstream))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
