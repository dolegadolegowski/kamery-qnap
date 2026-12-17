"""Positions of the cameras in the 3x3 TV mosaic.

Slot numbers run row by row 0..8. Slot 4 (the center) is reserved for the
"Otwórz furtkę" button drawn by the TV app, so it never holds a camera.

The layout lives in /data/layout.json (unencrypted, 0600). Every slot keeps the
camera id and a channel key (host:port:channel) so a layout survives an NVR
re-import, which creates new camera ids for the same channels.
"""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import UUID

from .fileio import read_json_object, write_json_atomic
from .models import CameraRecord

SLOT_COUNT = 9
BUTTON_SLOT = 4
CAMERA_SLOTS: tuple[int, ...] = tuple(slot for slot in range(SLOT_COUNT) if slot != BUTTON_SLOT)


class LayoutError(ValueError):
    """A layout change the caller asked for is not valid (shown to the user)."""


def channel_key(camera: CameraRecord) -> str:
    return f"{camera.host}:{camera.rtsp_port}:{camera.channel}"


@dataclass(frozen=True, slots=True)
class ResolvedLayout:
    revision: int
    slots: tuple[CameraRecord | None, ...]  # 9 entries, slot 4 always None

    def slot_of(self, camera_id: UUID) -> int | None:
        for index, camera in enumerate(self.slots):
            if camera is not None and camera.id == camera_id:
                return index
        return None


def resolve(
    stored: Sequence[dict[str, Any] | None] | None, cameras: Sequence[CameraRecord]
) -> list[CameraRecord | None]:
    """Map stored slot entries onto the current cameras.

    Entries are matched by id first, then by channel key. Unknown entries and
    duplicates are dropped. Cameras that have no slot fill the free camera slots
    in store order, so a new camera appears without any configuration.
    """

    by_id = {str(camera.id): camera for camera in cameras}
    by_key = {channel_key(camera): camera for camera in cameras}
    result: list[CameraRecord | None] = [None] * SLOT_COUNT
    used: set[UUID] = set()
    entries = list(stored or [])[:SLOT_COUNT]
    for slot, entry in enumerate(entries):
        if slot == BUTTON_SLOT or not isinstance(entry, dict):
            continue
        camera = by_id.get(str(entry.get("cameraId", "")))
        if camera is None:
            camera = by_key.get(str(entry.get("channelKey", "")))
        if camera is None or camera.id in used:
            continue
        result[slot] = camera
        used.add(camera.id)
    free = [slot for slot in CAMERA_SLOTS if result[slot] is None]
    for camera in cameras:
        if not free:
            break
        if camera.id in used:
            continue
        result[free.pop(0)] = camera
        used.add(camera.id)
    return result


class LayoutStore:
    FORMAT_VERSION = 1

    def __init__(self, path: Path):
        self.path = path
        self._lock = asyncio.Lock()

    def _read(self) -> tuple[int, list[dict[str, Any] | None] | None]:
        raw = read_json_object(self.path)
        if raw is None or raw.get("formatVersion") != self.FORMAT_VERSION:
            return 0, None
        revision = raw.get("revision")
        slots = raw.get("slots")
        if not isinstance(revision, int) or not isinstance(slots, list):
            return 0, None
        return revision, [item if isinstance(item, dict) else None for item in slots]

    async def get(self, cameras: Sequence[CameraRecord]) -> ResolvedLayout:
        async with self._lock:
            revision, stored = self._read()
        return ResolvedLayout(revision, tuple(resolve(stored, cameras)))

    async def put(
        self, requested: Sequence[str | None], cameras: Sequence[CameraRecord]
    ) -> ResolvedLayout:
        """Store an explicit layout: 9 camera ids (or None), slot 4 must be None."""

        if len(requested) != SLOT_COUNT:
            raise LayoutError("Układ musi mieć dokładnie 9 pól")
        if requested[BUTTON_SLOT] is not None:
            raise LayoutError("Środkowe pole jest zarezerwowane dla przycisku furtki")
        by_id = {str(camera.id): camera for camera in cameras}
        seen: set[str] = set()
        entries: list[dict[str, Any] | None] = []
        for value in requested:
            if value is None:
                entries.append(None)
                continue
            camera = by_id.get(str(value))
            if camera is None:
                raise LayoutError("Wybrana kamera nie istnieje")
            if str(camera.id) in seen:
                raise LayoutError("Kamera może zajmować tylko jedno pole")
            seen.add(str(camera.id))
            entries.append({"cameraId": str(camera.id), "channelKey": channel_key(camera)})
        async with self._lock:
            revision, _ = self._read()
            revision += 1
            write_json_atomic(
                self.path,
                {"formatVersion": self.FORMAT_VERSION, "revision": revision, "slots": entries},
            )
        return ResolvedLayout(revision, tuple(resolve(entries, cameras)))

    async def reset(self, cameras: Sequence[CameraRecord]) -> ResolvedLayout:
        """Back to the default order (store order), keeping the revision increasing."""

        async with self._lock:
            revision, _ = self._read()
            revision += 1
            write_json_atomic(
                self.path,
                {"formatVersion": self.FORMAT_VERSION, "revision": revision, "slots": []},
            )
        return ResolvedLayout(revision, tuple(resolve([], cameras)))
