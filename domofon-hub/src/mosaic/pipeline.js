// Mosaic pipeline: 3 camera decoders -> Node compositor -> one encoder
// (DESIGN.md 6.6).
//
// Events: 'state' whenever something visible in state() may have changed.

import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { layout, createCanvas, blitTile, fillRect, GREY, BLACK } from './compositor.js';
import { CameraSource, trackChild, killAllChildren } from './camera.js';
import { Encoder, buildSnapshotArgs } from './encoder.js';
import { TsFanout } from './ts-fanout.js';
import { silentLog } from '../log.js';

// Re-exported so callers can reach the process-exit cleanup from the pipeline module.
export { killAllChildren };

const OWN_FILE_RE = /^(seg_\d+\.ts|index\.m3u8|[^/]*\.m3u8\.tmp|seg_\d+\.ts\.tmp)$/;
const SNAPSHOT_TIMEOUT_MS = 5000;
const SNAPSHOT_CACHE_MS = 500;
// encoder restart back-off (2, 5, 10, 30, 60 s); reset after a run that produced output for 60 s
export const ENCODER_BACKOFF_MS = Object.freeze([2000, 5000, 10000, 30000, 60000]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class MosaicPipeline extends EventEmitter {
  /**
   * @param {object} opts
   * @param {object} opts.mosaic  cfg.mosaic
   * @param {object[]} opts.cameras
   * @param {object} [opts.cameraOptions] passed to every CameraSource (tests shorten/lengthen its backoff)
   * @param {number} [opts.idleCheckMs]
   * @param {number} [opts.encoderRestartMs] first encoder restart delay (default 2000)
   * @param {number[]} [opts.encoderBackoffMs] full restart back-off (default [encoderRestartMs, 5, 10, 30, 60 s])
   * @param {number} [opts.encoderStableMs] a run with output this long resets the back-off (60000)
   * @param {number} [opts.encoderWatchdogMs] no output (stdout or playlist update) this long -> SIGKILL
   *                 (default max(5 s, 4 x segmentSec))
   * @param {number} [opts.encoderStartGraceMs] the same limit before the first output (default 2 x watchdog, >= 10 s)
   * @param {number} [opts.encoderBlockedMs] the encoder has not taken a frame for this long -> SIGKILL (3000)
   * @param {number} [opts.livenessCheckMs] watchdog period (1000)
   * @param {number} [opts.playlistFreshMs] waitForPlaylist() only accepts a playlist updated this
   *                 recently (default max(4 s, 3 x segmentSec))
   */
  constructor(
    {
      mosaic,
      cameras = [],
      cameraOptions = {},
      idleCheckMs = 5000,
      encoderRestartMs = 2000,
      encoderBackoffMs = null,
      encoderStableMs = 60000,
      encoderWatchdogMs = null,
      encoderStartGraceMs = null,
      encoderBlockedMs = 3000,
      livenessCheckMs = 1000,
      playlistFreshMs = null,
    },
    { log = silentLog } = {},
  ) {
    super();
    this.m = mosaic;
    this.log = log;
    this.W = mosaic.width;
    this.H = mosaic.height;
    this.slots = layout(this.W, this.H);
    this._hlsDir = path.resolve(mosaic.hlsDir || path.join(os.tmpdir(), `domofon-hls-${process.pid}`));
    this._ffmpeg = mosaic.ffmpegPath || 'ffmpeg';
    this._mode = mosaic.mode === 'always' ? 'always' : 'on-demand'; // setMode() changes it at run time
    this.idleCheckMs = idleCheckMs;
    this.encoderRestartMs = encoderRestartMs;
    this.encoderBackoffMs =
      Array.isArray(encoderBackoffMs) && encoderBackoffMs.length ? encoderBackoffMs.slice() : [encoderRestartMs, ...ENCODER_BACKOFF_MS.slice(1)];
    const segMs = Math.round((mosaic.segmentSec || 1) * 1000);
    this.encoderStableMs = encoderStableMs;
    this.encoderWatchdogMs = encoderWatchdogMs ?? Math.max(5000, 4 * segMs);
    this.encoderStartGraceMs = encoderStartGraceMs ?? Math.max(10000, 2 * this.encoderWatchdogMs);
    this.encoderBlockedMs = encoderBlockedMs;
    this.livenessCheckMs = livenessCheckMs;
    this.playlistFreshMs = playlistFreshMs ?? Math.max(4000, 3 * segMs);
    this._ivNs = BigInt(Math.round(1e9 / mosaic.fps));

    const cams = [0, 1, 2].map((i) => cameras[i] || { id: `kamera${i + 1}`, name: `Kamera ${i + 1}`, url: '', slot: i });
    this._cams = cams.map(
      (camera, i) =>
        new CameraSource(
          {
            camera,
            slot: i,
            w: this.slots[i].w,
            h: this.slots[i].h,
            fps: mosaic.fps,
            ffmpegPath: this._ffmpeg,
            staleMs: mosaic.staleMs,
            connectTimeoutMs: mosaic.connectTimeoutMs,
            ...cameraOptions,
          },
          { log: log.child ? log.child(`kamera:${camera.id}`) : log },
        ),
    );
    for (const cam of this._cams) cam.on('state', () => this.emit('state'));

    this._fanout = new TsFanout();
    this._fanout.on('clients', () => this.emit('state'));

    this._desired = false;
    this._running = false;
    this._queue = Promise.resolve();
    this._enc = null;
    this._canvas = null;
    this._grey = [false, false, false];
    this._blocked = false;
    this._timer = null;
    this._idleTimer = null;
    this._restartTimer = null;
    this._liveTimer = null;
    this._blockedSince = null;
    this._encFailures = 0; // consecutive encoder exits (back-off index)
    this._encRetryAt = null;
    this._encStartedAt = 0;
    this._encOutputAt = 0;
    this._encHadOutput = false;
    this._encKillReason = null;
    this._encError = null;
    this._seqFloor = 0; // HLS segment numbers below this were already used (never reuse them)
    this._lastAccessAt = Date.now();
    this._startedAt = null;
    this._reason = null;
    this._stopReason = null;
    this._error = null;
    this._framesWritten = 0;
    this._skipped = 0;
    this._resyncs = 0;
    this._encoderRestarts = 0;
    this._snapshot = null; // { at, promise }
  }

  // ---- accessors
  get hlsDir() {
    return this._hlsDir;
  }
  isRunning() {
    return this._running;
  }
  /** The CameraSource of slot i (tests/diagnostics). */
  camera(i) {
    return this._cams[i];
  }
  get encoderPid() {
    return this._enc ? this._enc.pid : null;
  }
  get framesWritten() {
    return this._framesWritten;
  }
  /** The composed canvas (tests/diagnostics). Do not mutate. */
  get canvas() {
    return this._canvas;
  }
  touch() {
    this._lastAccessAt = Date.now();
  }
  get mode() {
    return this._mode;
  }

  /**
   * 'always' keeps the cameras connected and the encoder running (starts them if needed);
   * 'on-demand' lets the idle check stop them once nobody watches. A running mosaic is never
   * restarted, so a TV that is watching notices nothing. Also restarts an 'always' mosaic that
   * is down (a failed start, an admin stop): callers may repeat it.
   */
  setMode(mode) {
    if (mode !== 'always' && mode !== 'on-demand') throw new Error(`unknown mosaic mode: ${mode}`);
    if (mode !== this._mode) {
      this._mode = mode;
      this.log.info(mode === 'always' ? 'tryb FAST: mozaika stale gotowa' : 'tryb ECO: mozaika na żądanie');
      this.emit('state');
    }
    return mode === 'always' && !this._desired ? this.start('always') : this._queue;
  }

  // ---- lifecycle
  start(reason = 'api') {
    this.touch();
    if (this._desired) {
      if (reason === 'ring') this._retryNow();
      return this._queue;
    }
    this._desired = true;
    this._queue = this._queue
      .then(() => this._doStart(reason))
      .catch((err) => this._failStart(err));
    return this._queue;
  }

  /**
   * A ring while the mosaic is already wanted (FAST): whatever waits in a back-off after an earlier
   * failure is tried now, like in a cold start. Working cameras and a running encoder are untouched.
   */
  _retryNow() {
    if (!this._running) return;
    for (const cam of this._cams) cam.retryNow?.();
    if (this._enc || !this._restartTimer) return;
    clearTimeout(this._restartTimer);
    this._restartTimer = null;
    this._encFailures = 0;
    this._queue = this._queue
      .then(() => this._restartEncoder())
      .catch((err) => this.log.error(`ponowne uruchomienie enkodera: ${err.message}`));
  }

  /** Undoes a half-started run and lets the next start() try again. */
  async _failStart(err) {
    const msg = `Nie można uruchomić mozaiki: ${err.message}`;
    this.log.error(msg);
    this._desired = false;
    await this._doStop('start-failed', true).catch(() => {});
    this._error = msg;
    this.emit('state');
  }

  stop(reason = 'api') {
    this._desired = false;
    clearTimeout(this._restartTimer);
    this._restartTimer = null;
    this._queue = this._queue
      .then(() => this._doStop(reason))
      .catch((err) => this.log.error(`błąd zatrzymania mozaiki: ${err.message}`));
    return this._queue;
  }

  async _doStart(reason) {
    if (this._running || !this._desired) return;
    await this._prepareDir();
    if (!this._desired) return;
    this._canvas = createCanvas(this.W, this.H);
    fillRect(this._canvas, this.W, this.H, this.slots[3], BLACK);
    this._grey = [false, false, false];
    this._blocked = false;
    this._blockedSince = null;
    this._framesWritten = 0;
    this._skipped = 0;
    this._error = null;
    this._encError = null;
    this._encRetryAt = null;
    this._encFailures = 0;
    this._snapshot = null;
    this._reason = reason;
    this._stopReason = null;
    this._startedAt = Date.now();
    this._fanout.reset();
    this._startEncoder();
    for (const cam of this._cams) cam.start();
    this._running = true;
    this._t0 = process.hrtime.bigint();
    this._n = 0;
    this._timer = setTimeout(() => this._tick(), 0);
    this._idleTimer = setInterval(() => this._idleCheck(), this.idleCheckMs);
    this._liveTimer = setInterval(() => {
      this._livenessCheck().catch((err) => this.log.error(`watchdog enkodera: ${err.message}`));
    }, this.livenessCheckMs);
    this.log.info(`mozaika uruchomiona (${reason}), ${this.W}x${this.H}@${this.m.fps}, enkoder ${this.m.encoder}`);
    this.emit('state');
  }

  async _doStop(reason, force = false) {
    if (!this._running && !force) return;
    this._running = false;
    this._stopReason = reason;
    clearTimeout(this._timer);
    this._timer = null;
    clearInterval(this._idleTimer);
    this._idleTimer = null;
    clearInterval(this._liveTimer);
    this._liveTimer = null;
    clearTimeout(this._restartTimer);
    this._restartTimer = null;
    this._encRetryAt = null;
    const enc = this._enc;
    this._enc = null;
    this._fanout.closeAll();
    await Promise.all([enc ? enc.stop() : null, ...this._cams.map((c) => c.stop())]);
    this._framesWritten = 0;
    this._snapshot = null;
    await this._noteUsedNumbers();
    await this._cleanDir();
    this.log.info(`mozaika zatrzymana (${reason})`);
    this.emit('state');
  }

  /** First HLS segment number for a new encoder: above every number used so far (and >= epoch s). */
  _nextStartNumber() {
    return Math.max(Math.floor(Date.now() / 1000), this._seqFloor);
  }

  /** Raises _seqFloor past the numbers in the current playlist (the partial segment included). */
  async _noteUsedNumbers() {
    let text;
    try {
      text = await fsp.readFile(path.join(this._hlsDir, 'index.m3u8'), 'utf8');
    } catch {
      return;
    }
    const nums = [...text.matchAll(/^seg_(\d+)\.ts\s*$/gm)].map((x) => Number(x[1]));
    const seq = Number((/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text) || [])[1]);
    const top = Math.max(nums.length ? Math.max(...nums) : -1, Number.isFinite(seq) ? seq + nums.length - 1 : -1);
    if (top >= 0) this._seqFloor = Math.max(this._seqFloor, top + 2); // +1: the segment still being written
  }

  _startEncoder() {
    const enc = new Encoder(
      { mosaic: this.m, hlsDir: this._hlsDir, ffmpegPath: this._ffmpeg, startNumber: this._nextStartNumber() },
      { log: this.log },
    );
    enc.on('data', (chunk) => {
      if (enc !== this._enc) return;
      this._encOutputAt = Date.now();
      if (!this._encHadOutput) {
        this._encHadOutput = true;
        if (this._encError) {
          this._encError = null;
          this._encRetryAt = null;
          this.log.info('enkoder znowu wysyła obraz');
          this.emit('state');
        }
      }
      this._fanout.push(chunk);
    });
    enc.on('drain', () => {
      if (enc !== this._enc) return;
      this._blocked = false;
      this._blockedSince = null;
    });
    enc.on('exit', (info) => this._onEncoderExit(enc, info));
    this._enc = enc;
    this._blocked = false;
    this._blockedSince = null;
    this._encStartedAt = Date.now();
    this._encOutputAt = 0;
    this._encHadOutput = false;
    this._encKillReason = null;
    this._fanout.reset();
    enc.start();
  }

  /**
   * The encoder died (crash, start failure or the liveness watchdog). Only the encoder is restarted:
   * the cameras and the compose loop keep running (no RTSP reconnects, no grey tiles), with back-off
   * (encoderBackoffMs), reset after a run that produced output for encoderStableMs.
   */
  _onEncoderExit(enc, { code, signal, error }) {
    if (enc !== this._enc) return; // stopped on purpose
    this._enc = null;
    this._blocked = false;
    this._blockedSince = null;
    const now = Date.now();
    if (this._encHadOutput && now - this._encStartedAt >= this.encoderStableMs) this._encFailures = 0;
    this._encFailures++;
    const how = signal ? `sygnał ${signal}` : `kod ${code}`;
    const why = this._encKillReason ? ` – ${this._encKillReason}` : '';
    const detail = error ? `: ${error.split('\n').slice(-3).join(' | ')}` : '';
    this._encError = `Enkoder zakończył pracę (${how})${why}${detail}`;
    this._encKillReason = null;
    // TS clients reconnect to the next encoder's stream; the stale playlist and segments go away
    // (their numbers are remembered, the next encoder continues above them)
    this._fanout.closeAll();
    this._queue = this._queue
      .then(async () => {
        if (this._enc) return;
        await this._noteUsedNumbers();
        await this._cleanDir();
      })
      .catch((err) => this.log.error(`sprzątanie po enkoderze: ${err.message}`));
    if (!this._desired || !this._running) {
      this.log.warn(this._encError);
      this.emit('state');
      return;
    }
    const delay = this.encoderBackoffMs[Math.min(this._encFailures - 1, this.encoderBackoffMs.length - 1)];
    this._encRetryAt = now + delay;
    this.log.warn(`${this._encError} – ponowne uruchomienie enkodera za ${(delay / 1000).toFixed(delay < 10000 ? 1 : 0)} s (nieudane próby z rzędu: ${this._encFailures})`);
    this.emit('state');
    clearTimeout(this._restartTimer);
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (!this._desired) return;
      this._queue = this._queue
        .then(() => this._restartEncoder())
        .catch((err) => this.log.error(`ponowne uruchomienie enkodera: ${err.message}`));
    }, delay);
  }

  async _restartEncoder() {
    if (!this._running || !this._desired || this._enc) return;
    this._encRetryAt = null;
    this._encoderRestarts++;
    this._startEncoder();
    this.log.info(`enkoder uruchomiony ponownie (pid ${this._enc ? this._enc.pid : '?'}, próba ${this._encFailures})`);
    this.emit('state');
  }

  /** Kills an encoder that stopped taking frames or stopped producing output (hung hardware encoder). */
  async _livenessCheck() {
    const enc = this._enc;
    if (!this._running || !enc || enc.pid === null) return;
    const now = Date.now();
    if (this._blocked && this._blockedSince !== null && now - this._blockedSince > this.encoderBlockedMs) {
      return this._killHung(enc, `enkoder nie przyjmuje klatek od ${Math.round((now - this._blockedSince) / 1000)} s`);
    }
    let mtime = 0;
    try {
      mtime = (await fsp.stat(path.join(this._hlsDir, 'index.m3u8'))).mtimeMs;
    } catch { /* not written yet */ }
    if (enc !== this._enc) return;
    const playlistAt = mtime >= this._encStartedAt ? mtime : 0;
    const last = Math.max(this._encOutputAt, playlistAt);
    const limit = last ? this.encoderWatchdogMs : this.encoderStartGraceMs;
    const since = Date.now() - (last || this._encStartedAt);
    if (since > limit) this._killHung(enc, `brak danych z enkodera od ${Math.round(since / 1000)} s`);
  }

  _killHung(enc, reason) {
    if (enc !== this._enc) return;
    this._encKillReason = `watchdog: ${reason}`;
    this.log.warn(`watchdog: ${reason} – zabijam enkoder (pid ${enc.pid})`);
    enc.kill();
  }

  // ---- compose loop (drift-free)
  _tick() {
    this._timer = null;
    if (!this._running) return;
    try {
      this._composeAndWrite();
    } catch (err) {
      this.log.error(`błąd kompozycji: ${err.message}`);
    }
    this._n++;
    let next = this._t0 + BigInt(this._n) * this._ivNs;
    const now = process.hrtime.bigint();
    if (now - next > 3n * this._ivNs) {
      // far behind (event loop stall): resync instead of bursting frames
      this._resyncs++;
      this._t0 = now;
      this._n = 1;
      next = now + this._ivNs;
    }
    const ms = next > now ? Number(next - now) / 1e6 : 0;
    this._timer = setTimeout(() => this._tick(), ms);
  }

  _composeAndWrite() {
    const enc = this._enc;
    if (!enc || this._blocked || !enc.writable) {
      this._skipped++;
      return;
    }
    const { W, H, slots } = this;
    const staleMs = this.m.staleMs;
    for (let i = 0; i < 3; i++) {
      const cam = this._cams[i];
      const frame = cam.latestFrame();
      const age = cam.frameAgeMs();
      if (frame && age !== null && age < staleMs) {
        blitTile(this._canvas, W, H, frame, slots[i]);
        this._grey[i] = false;
      } else if (!this._grey[i]) {
        fillRect(this._canvas, W, H, slots[i], GREY);
        this._grey[i] = true;
      }
    }
    // The canvas is reused: never touch it again until the encoder has taken it.
    this._blocked = true;
    this._blockedSince = Date.now();
    // Unblock only once the whole buffer was handed to the OS (write callback /
    // 'drain'); write()'s return value alone is not enough for small frames.
    enc.write(this._canvas, () => {
      if (this._enc === enc) {
        this._blocked = false;
        this._blockedSince = null;
      }
    });
    this._framesWritten++;
    if (this._framesWritten === 1) this.emit('first-frame');
  }

  _idleCheck() {
    if (!this._running || this._mode !== 'on-demand') return;
    if (this._fanout.clientCount() > 0) return;
    const idleMs = Date.now() - this._lastAccessAt;
    if (idleMs > this.m.idleStopSec * 1000) {
      this.log.info(`brak odbiorców od ${Math.round(idleMs / 1000)} s – zatrzymuję mozaikę`);
      this.stop('idle');
    }
  }

  // ---- HLS directory
  async _prepareDir() {
    await fsp.mkdir(this._hlsDir, { recursive: true });
    await this._cleanDir();
  }

  async _cleanDir() {
    let names;
    try {
      names = await fsp.readdir(this._hlsDir);
    } catch {
      return;
    }
    // Only our own files: hlsDir may be configured to a shared directory.
    await Promise.all(names.filter((n) => OWN_FILE_RE.test(n)).map((n) => fsp.rm(path.join(this._hlsDir, n), { force: true })));
  }

  // ---- waiting
  /** Segments listed in index.m3u8, or 0 when it is missing or stale (no update for playlistFreshMs). */
  async _segmentCount() {
    try {
      const file = path.join(this._hlsDir, 'index.m3u8');
      const [text, st] = await Promise.all([fsp.readFile(file, 'utf8'), fsp.stat(file)]);
      if (Date.now() - st.mtimeMs > this.playlistFreshMs) return 0;
      return text.split('\n').filter((l) => l.startsWith('#EXTINF')).length;
    } catch {
      return 0;
    }
  }

  /**
   * Resolves true once index.m3u8 lists at least minSegments segments, the encoder is running and
   * the playlist is fresh (updated within playlistFreshMs): a frozen encoder never gets its stale
   * playlist served as live. A client waiting for the playlist counts as activity (no idle stop).
   */
  async waitForPlaylist(minSegments = 2, timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!this._desired && !this._running) return false;
      this.touch();
      if (this._running && this._enc && (await this._segmentCount()) >= minSegments) return true;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await sleep(Math.min(150, left));
    }
  }

  /** Resolves true once the compositor has written at least one frame. */
  waitForFrame(timeoutMs = 8000) {
    if (this._running && this._framesWritten > 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (v) => {
        clearTimeout(timer);
        this.off('first-frame', onFrame);
        resolve(v);
      };
      const onFrame = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.on('first-frame', onFrame);
    });
  }

  /** JPEG (~960 px wide) of the latest composed frame. */
  snapshotJpeg() {
    if (!this._canvas || this._framesWritten === 0) return Promise.reject(new Error('no frame yet'));
    const now = Date.now();
    if (this._snapshot && now - this._snapshot.at < SNAPSHOT_CACHE_MS) return this._snapshot.promise;
    const frame = Buffer.from(this._canvas);
    const promise = this._runSnapshot(frame);
    this._snapshot = { at: now, promise };
    promise.catch(() => {
      if (this._snapshot && this._snapshot.promise === promise) this._snapshot = null;
    });
    return promise;
  }

  _runSnapshot(frame) {
    return new Promise((resolve, reject) => {
      let proc;
      try {
        proc = spawn(this._ffmpeg, buildSnapshotArgs(this.W, this.H), { stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        reject(err);
        return;
      }
      trackChild(proc);
      const out = [];
      let errText = '';
      let settled = false;
      const finish = (err, buf) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(buf);
      };
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch { /* gone */ }
        finish(new Error('snapshot timeout'));
      }, SNAPSHOT_TIMEOUT_MS);
      proc.stdout.on('data', (c) => out.push(c));
      proc.stderr.on('data', (c) => {
        if (errText.length < 2000) errText += c.toString();
      });
      proc.stdin.on('error', () => {});
      proc.once('error', (err) => finish(err));
      proc.once('close', (code) => {
        const buf = Buffer.concat(out);
        if (code === 0 && buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8) finish(null, buf);
        else finish(new Error(`snapshot ffmpeg failed (code ${code}) ${errText.trim().split('\n').pop() || ''}`.trim()));
      });
      proc.stdin.end(frame);
    });
  }

  // ---- clients
  /** Adds a live.ts client; returns an unsubscribe function. An open client counts as activity. */
  addTsClient(res) {
    this.touch();
    const unsub = this._fanout.addClient(res);
    return () => {
      unsub();
      this.touch();
    };
  }

  tsClientCount() {
    return this._fanout.clientCount();
  }

  _encoderErrorText() {
    if (!this._encError) return null;
    if (this._encRetryAt === null) return this._encError;
    const s = Math.max(0, Math.ceil((this._encRetryAt - Date.now()) / 1000));
    return `${this._encError} – ponowna próba za ${s} s (nieudane próby z rzędu: ${this._encFailures})`;
  }

  state() {
    return {
      running: this._running,
      mode: this._mode,
      startedAt: this._running ? this._startedAt : null,
      reason: this._running ? this._reason : this._stopReason,
      lastAccessAgoMs: Date.now() - this._lastAccessAt,
      encoder: this.m.encoder,
      width: this.W,
      height: this.H,
      fps: this.m.fps,
      tsClients: this._fanout.clientCount(),
      error: this._error ?? this._encoderErrorText(),
      framesWritten: this._framesWritten,
      encoderRestarts: this._encoderRestarts,
      encoderFailures: this._encError ? this._encFailures : 0,
      encoderRetryAt: this._encRetryAt,
      cameras: this._cams.map((c) => c.state()),
    };
  }
}

// Make sure nothing survives a hard exit even if no pipeline was ever stopped.
process.once('exit', () => {
  try {
    killAllChildren();
  } catch { /* ignore */ }
});
