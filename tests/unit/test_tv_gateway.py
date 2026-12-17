from __future__ import annotations

import argparse
import asyncio

import pytest

from backend.app.tv_gateway import Relay, split_address


def test_split_address():
    assert split_address("0.0.0.0:8091") == ("0.0.0.0", 8091)  # noqa: S104
    assert split_address("imou-camera-viewer-app:8081") == ("imou-camera-viewer-app", 8081)
    for bad in ("nohost", ":80", "host:0", "host:x"):
        with pytest.raises(argparse.ArgumentTypeError):
            split_address(bad)


def test_relay_forwards_both_directions_and_survives_a_dead_upstream():
    async def scenario() -> None:
        async def echo(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            data = await reader.read(100)
            writer.write(b"echo:" + data)
            await writer.drain()
            writer.close()

        upstream = await asyncio.start_server(echo, "127.0.0.1", 0)
        port = upstream.sockets[0].getsockname()[1]
        relay = Relay(("127.0.0.1", port))
        gateway = await asyncio.start_server(relay.handle, "127.0.0.1", 0)
        gport = gateway.sockets[0].getsockname()[1]
        reader, writer = await asyncio.open_connection("127.0.0.1", gport)
        writer.write(b"GET /tv/api/info")
        await writer.drain()
        assert await asyncio.wait_for(reader.read(100), 2) == b"echo:GET /tv/api/info"
        writer.close()

        upstream.close()
        await upstream.wait_closed()
        reader, writer = await asyncio.open_connection("127.0.0.1", gport)
        assert await asyncio.wait_for(reader.read(100), 7) == b""  # closed, no crash
        writer.close()
        gateway.close()
        await gateway.wait_closed()

    asyncio.run(scenario())
