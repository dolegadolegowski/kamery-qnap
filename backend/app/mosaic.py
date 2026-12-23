"""The 3x3 TV mosaic: one ffmpeg child that reads the warm MediaMTX camera paths,
stacks them 3x3 (slot 4 black: the TV app draws the wicket button there) and
publishes H.264 to the MediaMTX path `tv_mosaic`, which MediaMTX serves as HLS.

The process runs only while a TV watches (on demand) or all the time (always on,
the FAST mode: see performance.py) and restarts, debounced, when the layout or the
set of online cameras changes.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import shutil
import time
from collections import deque
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Any

from .layout import BUTTON_SLOT, SLOT_COUNT

logger = logging.getLogger(__name__)

MOSAIC_PATH = "tv_mosaic"
WIDTH, HEIGHT = 1920, 1080
COLS = ROWS = 3
TILE_W, TILE_H = WIDTH // COLS, HEIGHT // ROWS
RESTART_DEBOUNCE_S = 2.0
STALL_S = 20.0
BACKOFF_S = (2.0, 5.0, 10.0, 30.0)
STOP_GRACE_S = 3.0


@dataclass(frozen=True, slots=True)
class MosaicInput:
    """One slot of the mosaic: a MediaMTX path name, or None for a black tile."""

    media_path: str | None


def xstack_layout() -> str:
    return "|".join(
        f"{(slot % COLS) * TILE_W}_{(slot // COLS) * TILE_H}" for slot in range(SLOT_COUNT)
    )


def build_ffmpeg_argv(
    inputs: Sequence[MosaicInput],
    *,
    ffmpeg: str,
    rtsp_base: str,
    fps: int,
    bitrate_kbps: int,
    threads: int,
    nice: str | None = None,
    preset: str = "veryfast",
) -> list[str]:
    """argv for the mosaic encoder (never run through a shell)."""

    if len(inputs) != SLOT_COUNT:
        raise ValueError("the mosaic needs exactly 9 inputs")
    argv: list[str] = [nice, "-n", "10"] if nice else []
    argv += [ffmpeg, "-hide_banner", "-loglevel", "warning", "-nostats", "-progress", "pipe:1"]
    # Only real cameras are inputs: every camera carries wall-clock timestamps, so xstack keeps
    # them in step. Empty tiles and slot 4 are painted by xstack's `fill` (a lavfi source would
    # start at t=0 and xstack would stall trying to bring it up to the wall clock).
    slots = [
        slot
        for slot, item in enumerate(inputs)
        if slot != BUTTON_SLOT and item.media_path is not None
    ]
    for slot in slots:
        argv += [
            "-rtsp_transport", "tcp",
            "-timeout", "5000000",
            "-fflags", "nobuffer+discardcorrupt",
            "-flags", "low_delay",
            # MediaMTX announces the codec in the SDP: a short probe keeps the sequential
            # opening of 8 inputs (and so the extra delay of the first tiles) small
            "-analyzeduration", "300000",
            "-probesize", "200000",
            "-use_wallclock_as_timestamps", "1",
            "-thread_queue_size", "512",
            "-threads", "1",
            "-i", f"{rtsp_base}/{inputs[slot].media_path}",
        ]
    if not slots:
        argv += ["-f", "lavfi", "-i", f"color=c=black:s={WIDTH}x{HEIGHT}:r={fps}"]
        chains = ["[0:v]format=yuv420p[out]"]
    else:
        chains = [
            # stretched to fill the 16:9 tile: NVR substreams such as 640x480 are the 16:9
            # picture squeezed, so keeping their 4:3 shape would narrow them with black bars
            f"[{index}:v]fps={fps},scale={TILE_W}:{TILE_H}:flags=fast_bilinear,setsar=1,"
            f"format=yuv420p[v{index}]"
            for index in range(len(slots))
        ]
        if len(slots) == 1:
            x, y = (slots[0] % COLS) * TILE_W, (slots[0] // COLS) * TILE_H
            chains.append(f"[v0]pad={WIDTH}:{HEIGHT}:{x}:{y}:color=black[out]")
        else:
            stack = "".join(f"[v{index}]" for index in range(len(slots)))
            layout = "|".join(
                f"{(slot % COLS) * TILE_W}_{(slot // COLS) * TILE_H}" for slot in slots
            )
            chains.append(
                f"{stack}xstack=inputs={len(slots)}:layout={layout}:fill=black,"
                f"pad={WIDTH}:{HEIGHT}:0:0:color=black[out]"
            )
    gop = str(fps)
    argv += [
        "-filter_complex_threads", str(threads),
        "-filter_complex", ";".join(chains),
        "-map", "[out]",
        "-an",
        "-fps_mode", "cfr",
        "-c:v", "libx264",
        "-preset", preset,
        "-tune", "zerolatency",
        "-profile:v", "main",
        "-pix_fmt", "yuv420p",
        "-r", str(fps),
        "-g", gop,
        "-keyint_min", gop,
        "-sc_threshold", "0",
        "-b:v", f"{bitrate_kbps}k",
        "-maxrate", f"{int(bitrate_kbps * 1.15)}k",
        "-bufsize", f"{bitrate_kbps}k",
        "-threads", str(threads),
        "-f", "rtsp",
        "-rtsp_transport", "tcp",
        f"{rtsp_base}/{MOSAIC_PATH}",
    ]
    return argv


class MosaicManager:
    """Runs at most one ffmpeg mosaic process while TVs are watching."""

    def __init__(
        self,
        *,
        ffmpeg: str,
        rtsp_base: str,
        fps: int,
        bitrate_kbps: int,
        threads: int,
        idle_seconds: float,
        always_on: bool = False,
        preset: str = "veryfast",
        inputs: Callable[[], Awaitable[list[MosaicInput]]],
        clock: Callable[[], float] = time.monotonic,
        spawn: Callable[..., Awaitable[Any]] | None = None,
    ):
        self.ffmpeg = ffmpeg
        self.rtsp_base = rtsp_base
        self.fps = fps
        self.bitrate_kbps = bitrate_kbps
        self.threads = threads
        self.idle_seconds = idle_seconds
        self.always_on = always_on
        self.preset = preset
        self._inputs = inputs
        self._clock = clock
        self._spawn: Callable[..., Awaitable[Any]] = spawn or asyncio.create_subprocess_exec
        self._wake = asyncio.Event()
        self._last_view: float | None = None
        self._restart_at: float | None = None
        self._next_start = 0.0
        self._failures = 0
        self._proc: asyncio.subprocess.Process | None = None
        self._last_progress = 0.0
        self._readers: list[asyncio.Task[None]] = []
        self._stderr_tail: deque[str] = deque(maxlen=8)
        self.last_error: str | None = None
        self.starts = 0
        self._task: asyncio.Task[None] | None = None
        self._stopping = False

    # -- public API ---------------------------------------------------------
    @property
    def running(self) -> bool:
        return self._proc is not None and self._proc.returncode is None

    def touch(self) -> None:
        """A TV is watching: start (or keep) the mosaic."""

        first = self._last_view is None or not self.wanted()
        self._last_view = self._clock()
        if first:
            self._wake.set()

    def wanted(self) -> bool:
        if self.always_on:
            return True
        return self._last_view is not None and (
            self._clock() - self._last_view < self.idle_seconds
        )

    def set_always_on(self, always_on: bool) -> None:
        """ECO/FAST switch: applies at once; a running mosaic is not restarted."""

        if self.always_on != always_on:
            self.always_on = always_on
            self._wake.set()

    def request_restart(self) -> None:
        """Layout or camera availability changed: rebuild the mosaic soon (debounced)."""

        if self.running:
            self._restart_at = self._clock() + RESTART_DEBOUNCE_S
            self._wake.set()

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run(), name="tv-mosaic")

    async def close(self) -> None:
        self._stopping = True
        self._wake.set()
        if self._task is not None:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        await self._stop_process()

    # -- supervisor -----------------------------------------------------------
    async def _run(self) -> None:
        while not self._stopping:
            await self.step()
            self._wake.clear()
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._wake.wait(), timeout=1.0)

    async def step(self) -> None:
        """One supervisor tick (public for tests)."""

        now = self._clock()
        if self._proc is not None and self._proc.returncode is not None:
            code = self._proc.returncode
            await self._reap()
            self._fail(f"ffmpeg zakończył pracę (kod {code})")
        if not self.wanted():
            if self._proc is not None:
                logger.info("tv_mosaic_idle_stop", extra={"event": "mosaic.stop"})
                await self._stop_process()
            self._restart_at = None
            return
        if self._proc is not None:
            if self._restart_at is not None and now >= self._restart_at:
                self._restart_at = None
                logger.info("tv_mosaic_restart", extra={"event": "mosaic.restart"})
                await self._stop_process()
                self._next_start = 0.0
            elif now - self._last_progress > STALL_S:
                await self._stop_process()
                self._fail("mozaika przestała się odświeżać")
                return
            else:
                return
        if now < self._next_start:
            return
        await self._start_process()

    def _fail(self, message: str) -> None:
        tail = " | ".join(self._stderr_tail)
        self.last_error = f"{message}: {tail}"[:500] if tail else message
        delay = BACKOFF_S[min(self._failures, len(BACKOFF_S) - 1)]
        self._failures += 1
        self._next_start = self._clock() + delay
        logger.warning(
            "tv_mosaic_failed",
            extra={"event": "mosaic.failed", "retryInSeconds": delay},
        )

    async def _start_process(self) -> None:
        inputs = await self._inputs()
        argv = build_ffmpeg_argv(
            inputs,
            ffmpeg=self.ffmpeg,
            rtsp_base=self.rtsp_base,
            fps=self.fps,
            bitrate_kbps=self.bitrate_kbps,
            threads=self.threads,
            nice=shutil.which("nice"),
            preset=self.preset,
        )
        self._stderr_tail.clear()
        try:
            proc = await self._spawn(
                *argv,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        except OSError as exc:
            self._fail(f"nie można uruchomić ffmpeg ({exc.__class__.__name__})")
            return
        self._proc = proc
        self.starts += 1
        self._last_progress = self._clock()
        cameras = sum(1 for item in inputs if item.media_path is not None)
        logger.info("tv_mosaic_started", extra={"event": "mosaic.start", "cameraCount": cameras})
        self._readers = [
            asyncio.create_task(self._read_progress(proc)),
            asyncio.create_task(self._read_stderr(proc)),
        ]

    async def _read_progress(self, proc: asyncio.subprocess.Process) -> None:
        assert proc.stdout is not None
        while True:
            line = await proc.stdout.readline()
            if not line:
                return
            if line.startswith((b"frame=", b"out_time_us=")):
                self._last_progress = self._clock()
                if self._failures:
                    self._failures = 0
                    self.last_error = None

    async def _read_stderr(self, proc: asyncio.subprocess.Process) -> None:
        assert proc.stderr is not None
        while True:
            line = await proc.stderr.readline()
            if not line:
                return
            text = line.decode("utf-8", "replace").strip()
            if text:
                self._stderr_tail.append(text[:200])

    async def _reap(self) -> None:
        for task in self._readers:
            task.cancel()
        for task in self._readers:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        self._readers = []
        self._proc = None

    async def _stop_process(self) -> None:
        proc = self._proc
        if proc is None:
            return
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                proc.terminate()
            try:
                await asyncio.wait_for(proc.wait(), timeout=STOP_GRACE_S)
            except TimeoutError:
                with contextlib.suppress(ProcessLookupError):
                    proc.kill()
                with contextlib.suppress(Exception):
                    await proc.wait()
        await self._reap()
