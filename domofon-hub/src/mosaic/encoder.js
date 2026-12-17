// Mosaic encoder: raw yuv420p on stdin -> H.264 -> tee(HLS files, MPEG-TS on stdout)
// (DESIGN.md 6.4).

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { trackChild, terminate, LineTail } from './camera.js';
import { silentLog } from '../log.js';

const TEE_UNSAFE_RE = /[[\]|:'\\]/;

/** Encoder-specific output arguments (G = fps*segmentSec, B = bitrateKbps). */
export function encoderPresetArgs(m) {
  const G = String(Math.round(m.fps * m.segmentSec));
  const B = Math.round(m.bitrateKbps);
  switch (m.encoder || 'libx264') {
    case 'libx264':
      return [
        '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'main', '-level', '4.0',
        '-pix_fmt', 'yuv420p', '-g', G, '-keyint_min', G, '-sc_threshold', '0',
        '-b:v', `${B}k`, '-maxrate', `${Math.round(B * 1.25)}k`, '-bufsize', `${B}k`,
      ];
    case 'videotoolbox':
      return ['-c:v', 'h264_videotoolbox', '-realtime', '1', '-profile:v', 'main', '-g', G, '-b:v', `${B}k`];
    case 'v4l2m2m':
      return ['-c:v', 'h264_v4l2m2m', '-pix_fmt', 'yuv420p', '-g', G, '-b:v', `${B}k`];
    case 'vaapi':
      return ['-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-g', G, '-b:v', `${B}k`];
    case 'qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-g', G, '-b:v', `${B}k`];
    default:
      throw new Error(`unknown encoder ${m.encoder}`);
  }
}

/**
 * The tee muxer output specification (HLS files + MPEG-TS on pipe:1).
 *
 * HLS: segment numbers must only grow across encoder restarts (RFC 8216 §6.2.2: the media sequence
 * of a live playlist never goes back, and a URI is never reused for other content), otherwise a
 * player that keeps playing through a restart freezes. The pipeline passes `startNumber` (above
 * every number already used); without it ffmpeg starts at the epoch second. `discont_start` marks
 * the first segment of a new encoder with EXT-X-DISCONTINUITY (its timestamps start again).
 *
 * MPEG-TS: PAT/PMT only at keyframes (ffmpeg forces them before every video keyframe; the periodic
 * 0.1 s PAT is pushed out to an hour), so a live.ts client, which TsFanout starts at a PAT, always
 * starts at an IDR frame with its SPS/PPS instead of up to one undecodable GOP.
 */
export function teeSpec(m, hlsDir, startNumber = null) {
  const seg = String(m.segmentSec);
  const start =
    Number.isSafeInteger(startNumber) && startNumber >= 0 ? `:start_number=${startNumber}` : ':hls_start_number_source=epoch';
  const hls =
    `[f=hls:hls_time=${seg}:hls_list_size=${m.listSize}` +
    ':hls_flags=delete_segments+omit_endlist+independent_segments+temp_file+discont_start' +
    `:hls_allow_cache=0${start}:hls_segment_filename=${hlsDir}/seg_%06d.ts]${hlsDir}/index.m3u8`;
  return `${hls}|[f=mpegts:mpegts_flags=resend_headers:pat_period=3600:sdt_period=3600]pipe:1`;
}

/** Pure: the encoder ffmpeg argv. opts.startNumber: first HLS segment number (see teeSpec). */
export function buildEncoderArgs(m, hlsDir, { startNumber = null } = {}) {
  const dir = String(hlsDir).replace(/\/+$/, '') || '/';
  if (TEE_UNSAFE_RE.test(dir)) throw new Error('hlsDir contains characters the tee muxer cannot take ([ ] | : \' \\)');
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  if (m.encoder === 'vaapi') args.push('-vaapi_device', m.vaapiDevice || '/dev/dri/renderD128');
  args.push(
    '-use_wallclock_as_timestamps', '1',
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${m.width}x${m.height}`, '-framerate', String(m.fps),
    '-i', 'pipe:0',
  );
  args.push(...encoderPresetArgs(m));
  args.push('-an', '-fps_mode', 'cfr', '-r', String(m.fps));
  args.push('-force_key_frames', `expr:gte(t,n_forced*${m.segmentSec})`);
  args.push(...(m.extraEncoderArgs || []).map(String));
  args.push('-f', 'tee', '-map', '0:v', teeSpec(m, dir, startNumber));
  return args;
}

/** Pure: one-shot JPEG of a raw W x H yuv420p frame read from stdin. */
export function buildSnapshotArgs(W, H) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-i', 'pipe:0',
    '-frames:v', '1', '-vf', 'scale=960:-2', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2', 'pipe:1',
  ];
}

/**
 * Wraps the encoder process.
 * Events: 'data' (MPEG-TS chunk), 'drain', 'exit' ({code, signal, error}).
 */
export class Encoder extends EventEmitter {
  constructor({ mosaic, hlsDir, ffmpegPath, killGraceMs = 2000, startNumber = null }, { log = silentLog } = {}) {
    super();
    this.mosaic = mosaic;
    this.hlsDir = path.resolve(hlsDir);
    this.ffmpegPath = ffmpegPath || mosaic.ffmpegPath || 'ffmpeg';
    this.killGraceMs = killGraceMs;
    this.startNumber = startNumber;
    this.log = log;
    this._proc = null;
    this._stderr = new LineTail(20);
  }

  get pid() {
    return this._proc && this._proc.pid !== undefined ? this._proc.pid : null;
  }

  get writable() {
    const p = this._proc;
    return !!(p && p.stdin && p.stdin.writable && !p.stdin.destroyed);
  }

  get stderrText() {
    return this._stderr.text();
  }

  start() {
    if (this._proc) return;
    const args = buildEncoderArgs(this.mosaic, this.hlsDir, { startNumber: this.startNumber });
    let proc;
    try {
      proc = spawn(this.ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      setImmediate(() => this.emit('exit', { code: null, signal: null, error: `Nie można uruchomić ffmpeg: ${err.message}` }));
      return;
    }
    trackChild(proc);
    this._proc = proc;
    this.log.debug(`enkoder: start ffmpeg pid=${proc.pid}`);
    proc.stdin.on('error', () => { /* EPIPE when the encoder dies; handled via 'exit' */ });
    proc.stdin.on('drain', () => this.emit('drain'));
    proc.stdout.on('data', (chunk) => this.emit('data', chunk));
    proc.stdout.on('error', () => {});
    proc.stderr.on('data', (chunk) => this._stderr.push(chunk));
    proc.stderr.on('error', () => {});
    let ended = false;
    const onEnd = (code, signal, err) => {
      if (ended) return;
      ended = true;
      if (this._proc === proc) this._proc = null;
      if (err) this._stderr.add(`Nie można uruchomić ffmpeg: ${err.code || err.message}`);
      this.emit('exit', { code, signal, error: this._stderr.text() });
    };
    proc.once('error', (err) => {
      if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) onEnd(null, null, err);
    });
    proc.once('exit', (code, signal) => onEnd(code, signal, null));
  }

  /** Writes one raw frame; cb fires once the data is handed to the OS. */
  write(buf, cb) {
    if (!this.writable) return false;
    return this._proc.stdin.write(buf, cb);
  }

  async stop() {
    const proc = this._proc;
    if (!proc) return;
    try {
      proc.stdin.destroy();
    } catch { /* ignore */ }
    await terminate(proc, this.killGraceMs);
  }

  /** SIGKILL (hung encoder); the 'exit' event follows. */
  kill() {
    const proc = this._proc;
    if (!proc) return;
    try {
      proc.kill('SIGKILL');
    } catch { /* gone */ }
  }
}
