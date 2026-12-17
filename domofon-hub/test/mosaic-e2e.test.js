// End-to-end mosaic test with the real local ffmpeg (DESIGN.md section 10):
// three lavfi cameras (red, green, blue) -> Node compositor -> libx264 -> HLS + TS.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { MosaicPipeline } from '../src/mosaic/pipeline.js';
import { liveChildren } from '../src/mosaic/camera.js';
import { averageColor, layout, GREY } from '../src/mosaic/compositor.js';
import { isPatStart, TS_PACKET } from '../src/mosaic/ts-fanout.js';
import { normalizeConfig } from '../src/config.js';

const FFMPEG = process.env.FFMPEG_PATH || (fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
const HAVE_FFMPEG = spawnSync(FFMPEG, ['-version'], { stdio: 'ignore' }).status === 0;
const SKIP = !HAVE_FFMPEG && 'ffmpeg not found';

// BT.601 limited range values of the lavfi colours after yuv420p conversion
const RED = { y: 81, u: 90, v: 240 };
const GREEN = { y: 81, u: 91, v: 81 }; // lavfi "green" is #008000
const BLUE = { y: 41, u: 240, v: 110 };
const BLACK = { y: 16, u: 128, v: 128 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function near(actual, expected, tol, what) {
  for (const k of ['y', 'u', 'v']) {
    assert.ok(Math.abs(actual[k] - expected[k]) <= tol, `${what}: ${k}=${actual[k].toFixed(1)} expected ~${expected[k]} (${JSON.stringify(actual)})`);
  }
}

async function waitFor(fn, timeoutMs, what) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timeout (${timeoutMs} ms) waiting for ${what}`);
    await sleep(50);
  }
}

function playlistInfo(hlsDir) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(hlsDir, 'index.m3u8'), 'utf8');
  } catch {
    return { seq: -1, segments: [], newest: -1 };
  }
  const seq = Number((/#EXT-X-MEDIA-SEQUENCE:(\d+)/.exec(text) || [])[1] ?? -1);
  const segments = text.split('\n').filter((l) => /^seg_\d+\.ts$/.test(l.trim())).map((l) => l.trim());
  const newest = segments.length ? Number(/seg_(\d+)\.ts/.exec(segments.at(-1))[1]) : -1;
  return { seq, segments, newest, text };
}

/** Decodes the first frame of a segment to raw yuv420p W x H. */
function decodeSegment(file, W, H) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'], {
    timeout: 10000,
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(r.status, 0, `decode ${file}: ${r.stderr}`);
  assert.equal(r.stdout.length, W * H * 1.5, 'decoded frame size');
  return r.stdout;
}

/** Quadrant colours of a frame, sampled inside each tile (16 px margin). */
function quadrants(frame, W, H) {
  return layout(W, H).map((s) => averageColor(frame, W, H, { x: s.x + 16, y: s.y + 16, w: s.w - 32, h: s.h - 32 }));
}

/** Waits for a segment that started after "now" and decodes it. */
async function freshSegmentFrame(hlsDir, W, H, timeoutMs = 8000) {
  const start = playlistInfo(hlsDir).newest;
  const info = await waitFor(() => {
    const i = playlistInfo(hlsDir);
    return i.newest >= start + 2 ? i : null;
  }, timeoutMs, 'a fresh HLS segment');
  const file = path.join(hlsDir, info.segments.at(-1));
  return { frame: decodeSegment(file, W, H), info };
}

class CollectRes extends EventEmitter {
  constructor() {
    super();
    this.chunks = [];
    this.writableLength = 0;
    this.destroyed = false;
    this.writableEnded = false;
  }
  write(b) {
    this.chunks.push(Buffer.from(b));
    return true;
  }
  end() {
    this.writableEnded = true;
    this.emit('close');
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
  data() {
    return Buffer.concat(this.chunks);
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pgrep(pattern) {
  const r = spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim().split('\n').filter(Boolean).map(Number) : [];
}

function makeCfg(hlsDir, mosaic = {}, urls) {
  const colours = urls || ['red', 'green', 'blue'].map((c) => `lavfi:color=c=${c}:s=640x360:r=15`);
  return normalizeConfig({
    server: { token: 'mosaic-e2e-token-000000000000000', port: 0 },
    cameras: [
      { id: 'furtka', name: 'Furtka', url: colours[0] },
      { id: 'brama', name: 'Brama', url: colours[1] },
      { id: 'drzwi', name: 'Drzwi', url: colours[2] },
    ],
    mosaic: {
      width: 640,
      height: 360,
      fps: 15,
      bitrateKbps: 1500,
      segmentSec: 1,
      listSize: 5,
      staleMs: 1500,
      connectTimeoutMs: 15000,
      hlsDir,
      ffmpegPath: FFMPEG,
      ...mosaic,
    },
    door: { type: 'none' },
    gate: { type: 'none' },
    ring: { sources: [{ type: 'webhook' }] },
  });
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('mosaic e2e: colours per quadrant, dead camera turns grey, playlist keeps advancing, clean stop', { timeout: 60000, skip: SKIP }, async (t) => {
  const hlsDir = tmpDir(t);
  const cfg = makeCfg(hlsDir);
  const W = cfg.mosaic.width;
  const H = cfg.mosaic.height;
  // A long restart backoff keeps the killed camera down for the rest of the test.
  const pipeline = new MosaicPipeline({ mosaic: cfg.mosaic, cameras: cfg.cameras, cameraOptions: { backoffMs: [60000] } });
  t.after(() => pipeline.stop('test-cleanup'));

  const states = [];
  pipeline.on('state', () => states.push(pipeline.state().running));
  await pipeline.start('test');
  assert.equal(pipeline.isRunning(), true);
  assert.ok(pipeline.encoderPid > 0);

  const ts = new CollectRes();
  pipeline.addTsClient(ts);
  assert.equal(pipeline.state().tsClients, 1);

  // HLS comes up
  assert.equal(await pipeline.waitForPlaylist(2, 20000), true, 'playlist with 2 segments');
  assert.equal(await pipeline.waitForFrame(1000), true);
  await waitFor(() => pipeline.state().cameras.every((c) => c.state === 'live'), 10000, 'all cameras live');

  // 1) quadrant colours in the newest segment
  const { frame, info } = await freshSegmentFrame(hlsDir, W, H);
  const q = quadrants(frame, W, H);
  near(q[0], RED, 10, 'top-left (furtka)');
  near(q[1], GREEN, 10, 'top-right (brama)');
  near(q[2], BLUE, 10, 'bottom-left (drzwi)');
  near(q[3], BLACK, 6, 'bottom-right');
  assert.match(info.text, /#EXT-X-INDEPENDENT-SEGMENTS/);
  assert.ok(!/#EXT-X-ENDLIST/.test(info.text));

  // 2) the TS fan-out client starts at a PAT and stays packet aligned
  await waitFor(() => ts.data().length > TS_PACKET * 50, 5000, 'TS data');
  const tsData = ts.data();
  assert.ok(isPatStart(tsData, 0), 'TS client starts at a PAT');
  assert.equal(tsData.length % TS_PACKET, 0);
  for (let off = 0; off < tsData.length; off += TS_PACKET) assert.equal(tsData[off], 0x47);

  // 2b) a client that joins mid-stream starts at a PAT whose next video packet is a keyframe (RAI)
  const late = new CollectRes();
  pipeline.addTsClient(late);
  await waitFor(() => late.data().length > TS_PACKET * 20, 5000, 'late TS data');
  const lateData = late.data();
  assert.ok(isPatStart(lateData, 0), 'late client starts at a PAT');
  let firstVideo = -1;
  for (let off = 0; off + TS_PACKET <= lateData.length; off += TS_PACKET) {
    const pid = ((lateData[off + 1] & 0x1f) << 8) | lateData[off + 2];
    if (pid !== 0 && (lateData[off + 1] & 0x40) && pid >= 0x100 && pid !== 0x1000) {
      firstVideo = off;
      break;
    }
  }
  assert.ok(firstVideo > 0 && firstVideo <= 4 * TS_PACKET, `video right after PAT/PMT (${firstVideo / TS_PACKET})`);
  const afc = (lateData[firstVideo + 3] >> 4) & 3;
  assert.ok((afc & 2) && lateData[firstVideo + 4] > 0 && (lateData[firstVideo + 5] & 0x40), 'first video packet has random_access_indicator');

  // 3) snapshot JPEG about 960 px wide
  const jpg = await pipeline.snapshotJpeg();
  assert.equal(jpg[0], 0xff);
  assert.equal(jpg[1], 0xd8);
  const dec = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], {
    input: jpg,
    timeout: 10000,
  });
  assert.equal(dec.status, 0, String(dec.stderr));
  assert.equal(dec.stdout.length, 960 * 540, 'snapshot is 960x540');

  // 4) kill the "brama" camera: its tile turns grey within staleMs + 2 s
  const before = playlistInfo(hlsDir);
  const cam = pipeline.camera(1);
  const victim = cam.pid;
  assert.ok(victim > 0);
  const killedAt = Date.now();
  process.kill(victim, 'SIGKILL');
  const slots = layout(W, H);
  await waitFor(
    () => {
      const c = averageColor(pipeline.canvas, W, H, slots[1]);
      return Math.abs(c.y - GREY.y) < 1 && Math.abs(c.u - GREY.u) < 1 && Math.abs(c.v - GREY.v) < 1;
    },
    cfg.mosaic.staleMs + 2000,
    'tile 1 grey on the canvas',
  );
  const greyAfterMs = Date.now() - killedAt;
  assert.ok(greyAfterMs <= cfg.mosaic.staleMs + 2000, `grey after ${greyAfterMs} ms`);
  assert.equal(pipeline.state().cameras[1].state, 'offline');
  assert.equal(pidAlive(victim), false);

  // ...and in the encoded stream, while the other tiles stay as they were
  const after = await freshSegmentFrame(hlsDir, W, H);
  const q2 = quadrants(after.frame, W, H);
  near(q2[1], GREY, 6, 'top-right after kill');
  near(q2[0], RED, 10, 'top-left after kill');
  near(q2[2], BLUE, 10, 'bottom-left after kill');
  near(q2[3], BLACK, 6, 'bottom-right after kill');
  assert.ok(after.info.newest > before.newest, 'playlist keeps advancing');
  assert.ok(after.info.seq > before.seq, 'media sequence advances');
  assert.equal(pipeline.isRunning(), true);

  // 5) stop leaves no ffmpeg behind
  const pids = [pipeline.encoderPid, ...[0, 1, 2].flatMap((i) => pipeline.camera(i).pids)];
  assert.ok(pids.length >= 4);
  await pipeline.stop('test');
  assert.equal(pipeline.isRunning(), false);
  for (const pid of pids) assert.equal(pidAlive(pid), false, `pid ${pid} still alive`);
  assert.deepEqual(liveChildren(), []);
  assert.deepEqual(pgrep(hlsDir), [], 'no encoder ffmpeg for this hlsDir');
  assert.ok(ts.writableEnded, 'TS clients are ended on stop');
  assert.equal(pipeline.state().tsClients, 0);
  assert.deepEqual(fs.readdirSync(hlsDir).filter((n) => /seg_|m3u8/.test(n)), [], 'HLS files cleaned');
  assert.ok(states.includes(true) && states.at(-1) === false);
});

test('mosaic e2e: encoder crash restarts only the encoder; segment numbers keep growing', { timeout: 45000, skip: SKIP }, async (t) => {
  const hlsDir = tmpDir(t);
  const cfg = makeCfg(hlsDir, { width: 320, height: 180, bitrateKbps: 500 }, ['lavfi:color=c=red:s=320x180:r=15', '', '']);
  const pipeline = new MosaicPipeline({ mosaic: cfg.mosaic, cameras: cfg.cameras, encoderRestartMs: 300 });
  t.after(() => pipeline.stop('test-cleanup'));
  await pipeline.start('test');
  assert.equal(await pipeline.waitForPlaylist(2, 20000), true);
  const ts = new CollectRes();
  pipeline.addTsClient(ts);
  const before = playlistInfo(hlsDir);
  assert.ok(before.seq >= 1e9, `segment numbers start at the epoch second (${before.seq})`);
  const first = pipeline.encoderPid;
  const camPid = pipeline.camera(0).pid;
  process.kill(first, 'SIGKILL');
  await waitFor(() => pipeline.state().error, 3000, 'encoder error reported');
  assert.match(pipeline.state().error, /Enkoder zakończył pracę/);
  assert.match(pipeline.state().error, /ponowna próba za \d+ s \(nieudane próby z rzędu: 1\)/);
  assert.equal(pipeline.state().encoderFailures, 1);
  assert.ok(ts.writableEnded, 'TS clients are ended so they reconnect to the new encoder');
  await waitFor(() => pipeline.encoderPid && pipeline.encoderPid !== first, 5000, 'new encoder');
  assert.equal(pipeline.state().encoderRestarts, 1);
  assert.equal(pipeline.camera(0).pid, camPid, 'the cameras keep running');
  assert.equal(pidAlive(camPid), true);
  assert.deepEqual(pipeline.camera(0).pids, [camPid], 'no camera respawn');
  assert.equal(await pipeline.waitForPlaylist(2, 20000), true, 'playlist again after restart');
  const after = playlistInfo(hlsDir);
  assert.ok(after.seq > before.newest, `media sequence only grows (${before.newest} -> ${after.seq})`);
  assert.match(after.text, /#EXT-X-DISCONTINUITY/, 'the new encoder starts with a discontinuity');
  await waitFor(() => pipeline.state().error === null, 5000, 'error cleared once the encoder sends again');
  // the disabled slots are grey, the live one red
  const { frame } = await freshSegmentFrame(hlsDir, 320, 180);
  const q = layout(320, 180).map((s) => averageColor(frame, 320, 180, { x: s.x + 8, y: s.y + 8, w: s.w - 16, h: s.h - 16 }));
  near(q[0], RED, 12, 'live tile');
  near(q[1], GREY, 6, 'disabled tile 1');
  near(q[2], GREY, 6, 'disabled tile 2');
  near(q[3], BLACK, 6, 'tile 3');
  assert.equal(pipeline.state().cameras[1].state, 'disabled');
  const pids = [first, pipeline.encoderPid, ...pipeline.camera(0).pids];
  await pipeline.stop('test');
  for (const pid of pids) assert.equal(pidAlive(pid), false);
  assert.deepEqual(liveChildren(), []);
});

test('mosaic e2e: an encoder that fails at start is retried with back-off; cameras are not respawned', { timeout: 30000, skip: SKIP }, async (t) => {
  const hlsDir = tmpDir(t);
  // an option ffmpeg rejects makes the encoder exit at once (like an unavailable hardware encoder)
  const cfg = makeCfg(hlsDir, { width: 320, height: 180, bitrateKbps: 300, extraEncoderArgs: ['-domofon_no_such_option', '1'] }, [
    'lavfi:color=c=red:s=320x180:r=15',
    '',
    '',
  ]);
  const warns = [];
  const log = { debug() {}, info() {}, warn: (m) => warns.push(m), error() {}, child() { return this; } };
  const pipeline = new MosaicPipeline({ mosaic: cfg.mosaic, cameras: cfg.cameras, encoderBackoffMs: [100, 300, 700, 1500] }, { log });
  t.after(() => pipeline.stop('test-cleanup'));
  await pipeline.start('test');
  await sleep(2300);
  const st = pipeline.state();
  // spawns at ~0, 0.1, 0.4, 1.1 s (next at 2.6 s): a fixed 100 ms delay would have given ~20
  assert.ok(st.encoderRestarts >= 2 && st.encoderRestarts <= 4, `encoder restarts ${st.encoderRestarts}`);
  assert.ok(st.encoderFailures >= 3, `failures ${st.encoderFailures}`);
  assert.match(st.error, /Enkoder zakończył pracę \(kod \d+\)/);
  assert.match(st.error, /ponowna próba za \d+ s \(nieudane próby z rzędu: \d\)/);
  assert.equal(typeof st.encoderRetryAt, 'number');
  assert.equal(pipeline.camera(0).pids.length, 1, 'the camera ffmpeg was started once and kept');
  assert.equal(st.cameras[0].restarts, 0);
  assert.equal(pipeline.isRunning(), true);
  assert.equal(await pipeline.waitForPlaylist(2, 300), false);
  assert.ok(warns.length <= st.encoderFailures + 1, `one log line per attempt (${warns.length})`);
  await pipeline.stop('test');
  assert.deepEqual(liveChildren(), []);
});

test('mosaic e2e: a hung encoder (SIGSTOP) is killed by the watchdog and replaced', { timeout: 40000, skip: SKIP }, async (t) => {
  const hlsDir = tmpDir(t);
  const cfg = makeCfg(hlsDir, { width: 320, height: 180, bitrateKbps: 300 }, ['lavfi:color=c=blue:s=320x180:r=15', '', '']);
  const pipeline = new MosaicPipeline({
    mosaic: cfg.mosaic,
    cameras: cfg.cameras,
    encoderRestartMs: 300,
    encoderWatchdogMs: 2500,
    encoderBlockedMs: 1500,
    livenessCheckMs: 200,
  });
  const stopped = [];
  t.after(async () => {
    for (const pid of stopped) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch { /* gone */ }
    }
    await pipeline.stop('test-cleanup');
  });
  await pipeline.start('test');
  assert.equal(await pipeline.waitForPlaylist(2, 20000), true);
  const hung = pipeline.encoderPid;
  const camPid = pipeline.camera(0).pid;
  stopped.push(hung);
  process.kill(hung, 'SIGSTOP');
  await waitFor(() => !pidAlive(hung), 6000, 'the hung encoder is killed');
  assert.match(pipeline.state().error || '', /watchdog/);
  await waitFor(() => pipeline.encoderPid && pipeline.encoderPid !== hung, 5000, 'a new encoder');
  assert.equal(pipeline.camera(0).pid, camPid, 'the camera kept running');
  assert.equal(await pipeline.waitForPlaylist(2, 20000), true, 'the stream comes back');
  await pipeline.stop('test');
  assert.deepEqual(liveChildren(), []);
});

test('mosaic e2e: a frozen playlist is not served as live (freshness check)', { timeout: 40000, skip: SKIP }, async (t) => {
  const hlsDir = tmpDir(t);
  const cfg = makeCfg(hlsDir, { width: 320, height: 180, bitrateKbps: 300 }, ['lavfi:color=c=blue:s=320x180:r=15', '', '']);
  // watchdog effectively off: only the freshness check is tested here
  const pipeline = new MosaicPipeline({
    mosaic: cfg.mosaic,
    cameras: cfg.cameras,
    encoderWatchdogMs: 600000,
    encoderStartGraceMs: 600000,
    encoderBlockedMs: 600000,
    playlistFreshMs: 1500,
  });
  let pid = null;
  t.after(async () => {
    try {
      if (pid) process.kill(pid, 'SIGCONT');
    } catch { /* gone */ }
    await pipeline.stop('test-cleanup');
  });
  await pipeline.start('test');
  assert.equal(await pipeline.waitForPlaylist(2, 20000), true);
  pid = pipeline.encoderPid;
  process.kill(pid, 'SIGSTOP');
  await sleep(2500);
  assert.equal(await pipeline.waitForPlaylist(2, 300), false, 'stale playlist -> not ready (HTTP 503)');
  process.kill(pid, 'SIGCONT');
  assert.equal(await pipeline.waitForPlaylist(2, 10000), true, 'fresh again after SIGCONT');
  await pipeline.stop('test');
  assert.deepEqual(liveChildren(), []);
});

test('mosaic e2e: on-demand idle stop, kept alive by touch() and TS clients', { timeout: 30000, skip: SKIP }, async (t) => {
  const hlsDir = tmpDir(t);
  const cfg = makeCfg(hlsDir, { width: 320, height: 180, bitrateKbps: 300 }, ['lavfi:color=c=blue:s=320x180:r=15', '', '']);
  // idleStopSec below the config minimum on purpose (constructed directly, not through config validation)
  const mosaic = { ...cfg.mosaic, idleStopSec: 1 };
  const pipeline = new MosaicPipeline({ mosaic, cameras: cfg.cameras, idleCheckMs: 100 });
  t.after(() => pipeline.stop('test-cleanup'));

  await pipeline.start('test');
  // a TS client keeps it running past idleStopSec
  const ts = new CollectRes();
  const unsub = pipeline.addTsClient(ts);
  await sleep(1500);
  assert.equal(pipeline.isRunning(), true, 'TS client keeps the mosaic alive');
  unsub(); // disconnect counts as the last access
  // touch() keeps it alive too
  for (let i = 0; i < 6; i++) {
    await sleep(250);
    pipeline.touch();
  }
  assert.equal(pipeline.isRunning(), true, 'touch keeps the mosaic alive');
  const pids = [pipeline.encoderPid, ...pipeline.camera(0).pids];
  await waitFor(() => !pipeline.isRunning(), 4000, 'idle stop');
  assert.equal(pipeline.state().reason, 'idle');
  await sleep(100);
  for (const pid of pids) assert.equal(pidAlive(pid), false);
  assert.deepEqual(liveChildren(), []);
  // start again after an idle stop
  await pipeline.start('again');
  assert.equal(await pipeline.waitForPlaylist(2, 20000), true);
  await pipeline.stop('test');
  assert.deepEqual(liveChildren(), []);
});

test('mode always: no idle stop', { timeout: 20000, skip: SKIP }, async (t) => {
  const hlsDir = tmpDir(t);
  const cfg = makeCfg(hlsDir, { width: 320, height: 180, bitrateKbps: 300, mode: 'always' }, ['', '', '']);
  const pipeline = new MosaicPipeline({ mosaic: { ...cfg.mosaic, idleStopSec: 1 }, cameras: cfg.cameras, idleCheckMs: 100 });
  t.after(() => pipeline.stop('test-cleanup'));
  await pipeline.start('always');
  await sleep(1500);
  assert.equal(pipeline.isRunning(), true);
  await pipeline.stop('test');
  assert.deepEqual(liveChildren(), []);
});

test('a failed start is reported and the next start() retries', { timeout: 10000 }, async (t) => {
  const base = tmpDir(t);
  const blocker = path.join(base, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const cfg = makeCfg(path.join(blocker, 'hls'), { width: 320, height: 180 }, ['', '', '']);
  const errors = [];
  const log = { debug() {}, info() {}, warn() {}, error: (m) => errors.push(m), child() { return this; } };
  const pipeline = new MosaicPipeline({ mosaic: cfg.mosaic, cameras: cfg.cameras }, { log });
  t.after(() => pipeline.stop('test-cleanup'));
  await pipeline.start('first');
  assert.equal(pipeline.isRunning(), false);
  assert.match(pipeline.state().error, /Nie można uruchomić mozaiki/);
  await pipeline.start('second');
  assert.equal(errors.filter((e) => /Nie można uruchomić mozaiki/.test(e)).length, 2, 'second start() tried again');
  assert.equal(await pipeline.waitForPlaylist(2, 300), false);
  assert.deepEqual(liveChildren(), []);
});
