"""ECO / FAST: how the service trades CPU for the start-up time of the TV picture.

- eco:  the mosaics run only while a TV watches (little CPU, the picture needs several seconds);
- fast: the mosaics stay connected to the cameras and encoded all the time, so a TV gets its
        picture in about a second (constant CPU load).

The mode lives in /data/performance.json. Until somebody chooses one in the panel it follows
MOSAIC_ALWAYS_ON. The Domofon hub in the same container (its own mosaic for the doorbell) reads
the same file (DOMOFON_PERFORMANCE_FILE), so one switch controls both.
"""

from __future__ import annotations

import os
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal, cast

from .fileio import read_json_object, write_json_atomic

Mode = Literal["eco", "fast"]
MODES: tuple[Mode, ...] = ("eco", "fast")
FILE_NAME = "performance.json"


class PerformanceStore:
    FORMAT_VERSION = 1

    def __init__(self, path: Path, *, default_fast: bool):
        self.path = path
        self._default: Mode = "fast" if default_fast else "eco"
        self.mode: Mode = self._default
        self.source: Literal["default", "user"] = "default"

    def load(self) -> Mode:
        """The effective mode; also writes it down, so the hub follows it from the start."""

        raw = read_json_object(self.path)
        chosen = raw is not None and raw.get("source") == "user" and raw.get("mode") in MODES
        if raw is not None and chosen:
            self.mode, self.source = cast(Mode, raw["mode"]), "user"
        else:
            self.mode, self.source = self._default, "default"
            if raw is None and self._unreadable():
                return self.mode  # a passing read error must not erase the user's choice
            if raw is None or raw.get("mode") != self.mode or raw.get("source") != "default":
                self._write(self.mode, "default")
        return self.mode

    def choose(self, mode: Mode) -> None:
        self._write(mode, "user")  # first the disk: a failed write changes nothing
        self.mode, self.source = mode, "user"

    def _unreadable(self) -> bool:
        try:
            self.path.read_bytes()
        except FileNotFoundError:
            return False
        except OSError:
            return True
        return False

    def _write(self, mode: Mode, source: str) -> None:
        write_json_atomic(
            self.path, {"formatVersion": self.FORMAT_VERSION, "mode": mode, "source": source}
        )


def _container_cpu_seconds() -> float | None:
    """CPU time of this container (app, MediaMTX, ffmpeg and hub): cgroup v2, then v1."""

    try:
        for line in Path("/sys/fs/cgroup/cpu.stat").read_text(encoding="ascii").splitlines():
            if line.startswith("usage_usec "):
                return int(line.split()[1]) / 1e6
    except (OSError, ValueError, IndexError):
        pass
    for name in ("cpuacct", "cpu,cpuacct"):
        try:
            text = Path(f"/sys/fs/cgroup/{name}/cpuacct.usage").read_text(encoding="ascii")
            return int(text) / 1e9
        except (OSError, ValueError):
            continue
    return None


class CpuMeter:
    """Average CPU cores in use, measured between two samples at least `min_window` apart."""

    def __init__(
        self,
        read: Callable[[], float | None] = _container_cpu_seconds,
        clock: Callable[[], float] = time.monotonic,
        min_window: float = 5.0,
    ):
        self._read = read
        self._clock = clock
        self._min_window = min_window
        self._last: tuple[float, float] | None = None
        self.cores_used: float | None = None

    def sample(self) -> None:
        now = self._clock()
        if self._last is not None and now - self._last[0] < self._min_window:
            return
        used = self._read()
        if used is None:
            self._last, self.cores_used = None, None
            return
        if self._last is not None and used >= self._last[1]:
            self.cores_used = (used - self._last[1]) / (now - self._last[0])
        self._last = (now, used)

    def public(self) -> dict[str, Any] | None:
        if self.cores_used is None:
            return None
        return {"coresUsed": round(self.cores_used, 2), "cores": os.cpu_count() or 1}
