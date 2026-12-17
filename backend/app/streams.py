from __future__ import annotations

import httpx
from fastapi import HTTPException, Request, status
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask

from .media import MediaGateway

FORWARDED_HEADERS = frozenset(
    {"content-type", "content-length", "cache-control", "etag", "last-modified", "accept-ranges"}
)


async def proxy_stream(
    media: MediaGateway, stream_path: str, request: Request
) -> StreamingResponse:
    """Stream one HLS playlist/segment from MediaMTX (the caller checked the path)."""

    if ".." in stream_path or "\\" in stream_path:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Nieprawidłowa ścieżka strumienia")
    upstream_headers = {"Accept": request.headers.get("Accept", "*/*")}
    if request.headers.get("Range"):
        upstream_headers["Range"] = request.headers["Range"]
    upstream_request = media.hls_client.build_request(
        "GET",
        "/" + stream_path,
        params=request.query_params,
        headers=upstream_headers,
    )
    try:
        upstream = await media.hls_client.send(upstream_request, stream=True)
    except httpx.HTTPError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Brama wideo nie odpowiada") from exc
    if upstream.status_code >= 400:
        await upstream.aclose()
        raise HTTPException(upstream.status_code, "Strumień jest chwilowo niedostępny")
    safe_headers = {
        key: value for key, value in upstream.headers.items() if key.lower() in FORWARDED_HEADERS
    }
    return StreamingResponse(
        upstream.aiter_raw(),
        status_code=upstream.status_code,
        headers=safe_headers,
        background=BackgroundTask(upstream.aclose),
    )
