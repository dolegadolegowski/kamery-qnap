// Per-camera ffmpeg decoder emitting raw yuv420p tiles (DESIGN.md 6.3).
//
// Also hosts the child-process registry shared by every ffmpeg spawned by the
// mosaic: a process 'exit' hook SIGKILLs whatever is still alive.

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { frameSize } from './compositor.js';
import { redact, silentLog } from '../log.js';

// ---------------------------------------------------------------------------
// Child registry

const children = new Set();
let exitHookInstalled = false;

function isAlive(proc) {
  return proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null;
}

/** Remembers a spawned child so it is SIGKILLed on process exit. */
export function trackChild(proc) {
  children.add(proc);
  const forget = () => children.delete(proc);
  proc.once('exit', forget);
  proc.once('error', () => {
    if (!isAlive(proc)) forget();
  });
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', killAllChildren);
  }
  return proc;
}

/** SIGKILLs every tracked child (synchronous, safe inside process.on('exit')). */
export function killAllChildren() {
  for (const proc of children) {
    try {
      if (isAlive(proc)) proc.kill('SIGKILL');
    } catch { /* already gone */ }
  }
}

/** Tracked children that are still running (tests). */
export function liveChildren() {
  return [...children].filter(isAlive);
}

/** SIGTERM, then SIGKILL after graceMs. Resolves once the process has exited. */
export function terminate(proc, graceMs = 2000) {
  return new Promise((resolve) => {
    if (!proc || !isAlive(proc)) return resolve();
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch { /* gone */ }
    }, graceMs);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      proc.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export const CAMERA_URL_PLACEHOLDER = '<adres kamery>';
const ANY_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

/**
 * Removes a camera's address from an ffmpeg stderr line: first the exact configured URL (it may
 * hold a password that no generic pattern can find, e.g. one with an unencoded '/' or '#'), then
 * any other scheme://… token. ffmpeg prints the input URL verbatim in its errors, and these lines
 * end up in state().cameras[].error, which every `view` client can read.
 */
export function scrubCameraUrl(line, url) {
  let s = String(line);
  const u = typeof url === 'string' ? url : '';
  if (u.length >= 4 && s.includes(u)) s = s.split(u).join(CAMERA_URL_PLACEHOLDER);
  return s.replace(ANY_URL_RE, CAMERA_URL_PLACEHOLDER);
}

/**
 * Splits a stream into lines and keeps the last `max` (scrubbed, redacted, then cut to 500 chars:
 * redaction runs on the whole line, so a secret cut at the boundary cannot escape it).
 */
export class LineTail {
  constructor(max = 20, scrub = null) {
    this.max = max;
    this.scrub = typeof scrub === 'function' ? scrub : null;
    this.lines = [];
    this._partial = '';
  }
  push(chunk) {
    const text = this._partial + chunk.toString('utf8');
    const parts = text.split(/\r?\n|\r/);
    this._partial = parts.pop() || '';
    if (this._partial.length > 4096) this._partial = this._partial.slice(-4096);
    for (const p of parts) if (p.trim()) this.add(p);
  }
  add(line) {
    let s = String(line);
    if (this.scrub) s = this.scrub(s);
    s = redact(s);
    this.lines.push(s.length > 500 ? s.slice(0, 500) + '…' : s);
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
  }
  text() {
    return this.lines.length ? this.lines.join('\n') : null;
  }
  last() {
    return this.lines.length ? this.lines[this.lines.length - 1] : null;
  }
  clear() {
    this.lines = [];
    this._partial = '';
  }
}

// ---------------------------------------------------------------------------
// Frame assembly

/**
 * Assembles stdout chunks into exact frame-size buffers. Two preallocated
 * buffers are swapped, so `latest` stays valid while the next frame fills.
 */
export class FrameAssembler {
  constructor(size, onFrame = () => {}) {
    this.size = size;
    this._fill = Buffer.allocUnsafe(size);
    this._spare = Buffer.allocUnsafe(size);
    this._off = 0;
    this.latest = null;
    this.onFrame = onFrame;
  }
  push(chunk) {
    let pos = 0;
    const len = chunk.length;
    while (pos < len) {
      const n = Math.min(this.size - this._off, len - pos);
      chunk.copy(this._fill, this._off, pos, pos + n);
      this._off += n;
      pos += n;
      if (this._off === this.size) {
        const done = this._fill;
        this._fill = this._spare;
        this._spare = done;
        this._off = 0;
        this.latest = done;
        this.onFrame(done);
      }
    }
  }
  /** Drops a partially filled frame (new process). */
  reset() {
    this._off = 0;
  }
  clear() {
    this._off = 0;
    this.latest = null;
  }
}

// ---------------------------------------------------------------------------
// argv

/**
 * Pure: the ffmpeg argv for one camera. Arguments go straight to spawn() (no
 * shell), so URLs cannot inject anything.
 */
export function buildCameraArgs(camera, { w, h, fps }) {
  const url = String(camera.url || '');
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  let input;
  let pre = [];
  if (/^rtsps?:\/\//i.test(url)) {
    args.push('-rtsp_transport', camera.transport || 'tcp', '-timeout', '10000000');
    input = url;
  } else if (/^https?:\/\//i.test(url)) {
    input = url;
  } else if (url.startsWith('lavfi:')) {
    pre = ['-re', '-f', 'lavfi'];
    input = url.slice('lavfi:'.length);
  } else if (url.startsWith('file:')) {
    pre = ['-re', '-stream_loop', '-1'];
    input = url.slice('file:'.length);
  } else {
    throw new Error(url ? 'unsupported camera url scheme' : 'camera url is empty');
  }
  if (!input) throw new Error('camera url has no input');
  args.push('-fflags', 'nobuffer+discardcorrupt', '-flags', 'low_delay', '-analyzeduration', '1000000', '-probesize', '1000000');
  args.push(...pre);
  args.push('-i', input);
  args.push('-map', '0:v:0', '-an', '-sn', '-dn');
  args.push(
    '-vf',
    `scale=w=${w}:h=${h}:force_original_aspect_ratio=decrease:flags=fast_bilinear,` +
      `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,fps=${fps},format=yuv420p`,
  );
  args.push('-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1');
  return args;
}

// ---------------------------------------------------------------------------
// CameraSource

export const DEFAULT_BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10000, 30000]);

/**
 * Events: 'state' (state string changed), 'frame' is NOT emitted per frame to
 * keep overhead low; poll latestFrame()/frameAgeMs().
 */
export class CameraSource extends EventEmitter {
  constructor(
    {
      camera,
      slot = camera?.slot ?? 0,
      w,
      h,
      fps,
      ffmpegPath = 'ffmpeg',
      staleMs = 4000,
      connectTimeoutMs = 15000,
      backoffMs = DEFAULT_BACKOFF_MS,
      liveResetMs = 60000,
      watchdogIntervalMs = 250,
      killGraceMs = 2000,
    },
    { log = silentLog } = {},
  ) {
    super();
    this.camera = camera;
    this.slot = slot;
    this.w = w;
    this.h = h;
    this.fps = fps;
    this.ffmpegPath = ffmpegPath;
    this.staleMs = staleMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.backoffMs = backoffMs && backoffMs.length ? backoffMs : DEFAULT_BACKOFF_MS;
    this.liveResetMs = liveResetMs;
    this.watchdogIntervalMs = watchdogIntervalMs;
    this.killGraceMs = killGraceMs;
    this.log = log;
    this._assembler = new FrameAssembler(frameSize(w, h), () => this._onFrame());
    this._stderr = new LineTail(20, (line) => scrubCameraUrl(line, this.camera && this.camera.url));
    this._started = false;
    this._proc = null;
    this._restartTimer = null;
    this._watchdog = null;
    this._backoffIdx = 0;
    this._restarts = 0;
    this._spawnAt = 0;
    this._procFrames = 0;
    this._lastFrameAt = null;
    this._liveSince = null;
    this._killedByWatchdog = false;
    this._lastState = this._computeState();
    this._pids = [];
  }

  get id() {
    return this.camera.id;
  }
  get name() {
    return this.camera.name;
  }
  get enabled() {
    return !!this.camera.url;
  }
  /** pid of the running ffmpeg, or null. */
  get pid() {
    return this._proc && this._proc.pid !== undefined ? this._proc.pid : null;
  }
  /** Every pid spawned since construction (tests). */
  get pids() {
    return this._pids.slice();
  }

  start() {
    if (this._started) return;
    this._started = true;
    this._backoffIdx = 0;
    this._restarts = 0;
    this._stderr.clear();
    if (!this.enabled) {
      this._emitIfChanged();
      return;
    }
    this._spawn();
    this._watchdog = setInterval(() => this._tick(), this.watchdogIntervalMs);
  }

  /** Waiting in the back-off after a failure: connects now, from the shortest delay again. */
  retryNow() {
    if (!this._started || !this._restartTimer) return;
    clearTimeout(this._restartTimer);
    this._backoffIdx = 0;
    this._spawn();
  }

  async stop() {
    this._started = false;
    clearTimeout(this._restartTimer);
    this._restartTimer = null;
    clearInterval(this._watchdog);
    this._watchdog = null;
    const proc = this._proc;
    this._proc = null;
    this._assembler.clear();
    this._lastFrameAt = null;
    this._procFrames = 0;
    this._liveSince = null;
    this._emitIfChanged();
    if (proc) await terminate(proc, this.killGraceMs);
  }

  latestFrame() {
    return this._assembler.latest;
  }

  frameAgeMs() {
    return this._lastFrameAt === null ? null : Date.now() - this._lastFrameAt;
  }

  state() {
    const st = this._computeState();
    const age = this.frameAgeMs();
    return {
      id: this.camera.id,
      name: this.camera.name,
      slot: this.slot,
      state: st,
      lastFrameAgeMs: age,
      restarts: this._restarts,
      error: st === 'live' || st === 'disabled' || st === 'idle' ? null : this._stderr.text(),
    };
  }

  _computeState() {
    if (!this.camera.url) return 'disabled';
    if (!this._started) return 'idle';
    if (!this._proc) return 'offline';
    if (this._procFrames === 0) return 'connecting';
    const age = this.frameAgeMs();
    return age !== null && age < this.staleMs ? 'live' : 'stale';
  }

  _emitIfChanged() {
    const st = this._computeState();
    if (st !== this._lastState) {
      const prev = this._lastState;
      this._lastState = st;
      this.log.debug(`kamera ${this.camera.id}: ${prev} -> ${st}`);
      this.emit('state', st, prev);
    }
  }

  _spawn() {
    this._restartTimer = null;
    if (!this._started) return;
    let args;
    try {
      args = buildCameraArgs(this.camera, { w: this.w, h: this.h, fps: this.fps });
    } catch (err) {
      this._stderr.add(`Błędny adres kamery: ${err.message}`);
      this._emitIfChanged();
      return;
    }
    let proc;
    try {
      proc = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this._stderr.add(`Nie można uruchomić ffmpeg: ${err.message}`);
      this._scheduleRestart();
      return;
    }
    trackChild(proc);
    if (proc.pid !== undefined) this._pids.push(proc.pid);
    this._proc = proc;
    this._spawnAt = Date.now();
    this._procFrames = 0;
    this._liveSince = null;
    this._assembler.reset();
    this.log.debug(`kamera ${this.camera.id}: start ffmpeg pid=${proc.pid}`);
    proc.stdout.on('data', (chunk) => {
      if (proc === this._proc) this._assembler.push(chunk);
    });
    proc.stderr.on('data', (chunk) => this._stderr.push(chunk));
    proc.stdout.on('error', () => {});
    proc.stderr.on('error', () => {});
    let ended = false;
    const onEnd = (code, signal, err) => {
      if (ended) return;
      ended = true;
      this._onExit(proc, code, signal, err);
    };
    proc.once('error', (err) => {
      if (!isAlive(proc)) onEnd(null, null, err);
    });
    proc.once('exit', (code, signal) => onEnd(code, signal, null));
    this._emitIfChanged();
  }

  _onFrame() {
    const now = Date.now();
    this._lastFrameAt = now;
    this._procFrames++;
    if (this._procFrames === 1) {
      this._liveSince = now;
      this._emitIfChanged();
    }
  }

  _onExit(proc, code, signal, err) {
    if (proc !== this._proc) return; // stopped on purpose, or an older process
    this._proc = null;
    if (err) this._stderr.add(`Nie można uruchomić ffmpeg: ${err.code || err.message}`);
    else if (!this._killedByWatchdog) {
      this._stderr.add(`ffmpeg zakończył pracę (${signal ? `sygnał ${signal}` : `kod ${code}`})`);
    }
    this._killedByWatchdog = false;
    if (!this._started) return;
    this._scheduleRestart();
  }

  _scheduleRestart() {
    const delay = this.backoffMs[Math.min(this._backoffIdx, this.backoffMs.length - 1)];
    this._backoffIdx++;
    this.log.info(`kamera ${this.camera.id}: restart za ${delay} ms`);
    clearTimeout(this._restartTimer);
    this._restartTimer = setTimeout(() => {
      this._restarts++;
      this._spawn();
    }, delay);
    this._emitIfChanged();
  }

  _tick() {
    const proc = this._proc;
    if (proc) {
      const now = Date.now();
      const ref = this._procFrames > 0 ? this._lastFrameAt : this._spawnAt;
      if (now - ref > this.connectTimeoutMs) {
        const s = Math.round(this.connectTimeoutMs / 1000);
        this._stderr.add(
          this._procFrames > 0 ? `brak nowych klatek przez ${s} s – restart ffmpeg` : `brak obrazu po ${s} s od startu – restart ffmpeg`,
        );
        this._killedByWatchdog = true;
        this.log.warn(`kamera ${this.camera.id}: watchdog – brak klatek, restart`);
        try {
          proc.kill('SIGKILL');
        } catch { /* gone */ }
      } else {
        const age = this.frameAgeMs();
        if (this._procFrames > 0 && age !== null && age < this.staleMs) {
          if (this._liveSince === null) this._liveSince = now;
          else if (now - this._liveSince >= this.liveResetMs) this._backoffIdx = 0;
        } else {
          this._liveSince = null;
        }
      }
    }
    this._emitIfChanged();
  }
}
