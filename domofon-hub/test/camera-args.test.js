import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { buildCameraArgs, FrameAssembler, CameraSource, LineTail, liveChildren } from '../src/mosaic/camera.js';
import { averageColor } from '../src/mosaic/compositor.js';

const FFMPEG = process.env.FFMPEG_PATH || (fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
const HAVE_FFMPEG = spawnSync(FFMPEG, ['-version'], { stdio: 'ignore' }).status === 0;

const OPT = { w: 960, h: 540, fps: 15 };
const VF = 'scale=w=960:h=540:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=960:540:(ow-iw)/2:(oh-ih)/2:color=black,fps=15,format=yuv420p';
const HEAD = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
const COMMON = ['-fflags', 'nobuffer+discardcorrupt', '-flags', 'low_delay', '-analyzeduration', '1000000', '-probesize', '1000000'];
const TAIL = ['-map', '0:v:0', '-an', '-sn', '-dn', '-vf', VF, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1'];

test('buildCameraArgs: rtsp with default tcp transport', () => {
  const url = 'rtsp://admin:pa ss;rm -rf@127.0.0.1:554/cam/realmonitor?channel=1&subtype=1';
  assert.deepEqual(buildCameraArgs({ url }, OPT), [
    ...HEAD, '-rtsp_transport', 'tcp', '-timeout', '10000000', ...COMMON, '-i', url, ...TAIL,
  ]);
});

test('buildCameraArgs: rtsp udp and rtsps', () => {
  assert.deepEqual(buildCameraArgs({ url: 'rtsp://h/x', transport: 'udp' }, OPT), [
    ...HEAD, '-rtsp_transport', 'udp', '-timeout', '10000000', ...COMMON, '-i', 'rtsp://h/x', ...TAIL,
  ]);
  assert.deepEqual(buildCameraArgs({ url: 'rtsps://h:322/x' }, OPT), [
    ...HEAD, '-rtsp_transport', 'tcp', '-timeout', '10000000', ...COMMON, '-i', 'rtsps://h:322/x', ...TAIL,
  ]);
});

test('buildCameraArgs: http(s)', () => {
  assert.deepEqual(buildCameraArgs({ url: 'https://h/live.m3u8' }, OPT), [...HEAD, ...COMMON, '-i', 'https://h/live.m3u8', ...TAIL]);
  assert.deepEqual(buildCameraArgs({ url: 'http://h/mjpeg' }, OPT), [...HEAD, ...COMMON, '-i', 'http://h/mjpeg', ...TAIL]);
});

test('buildCameraArgs: lavfi and file', () => {
  assert.deepEqual(buildCameraArgs({ url: 'lavfi:color=c=red:s=640x360:r=15' }, OPT), [
    ...HEAD, ...COMMON, '-re', '-f', 'lavfi', '-i', 'color=c=red:s=640x360:r=15', ...TAIL,
  ]);
  assert.deepEqual(buildCameraArgs({ url: 'file:/data/demo clip.mp4' }, OPT), [
    ...HEAD, ...COMMON, '-re', '-stream_loop', '-1', '-i', '/data/demo clip.mp4', ...TAIL,
  ]);
});

test('buildCameraArgs: tile size and fps go into the filter', () => {
  const args = buildCameraArgs({ url: 'lavfi:testsrc' }, { w: 320, h: 180, fps: 10 });
  assert.equal(
    args[args.indexOf('-vf') + 1],
    'scale=w=320:h=180:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=320:180:(ow-iw)/2:(oh-ih)/2:color=black,fps=10,format=yuv420p',
  );
});

test('buildCameraArgs: unsupported or empty url throws', () => {
  assert.throws(() => buildCameraArgs({ url: 'ftp://h/x' }, OPT));
  assert.throws(() => buildCameraArgs({ url: '' }, OPT));
  assert.throws(() => buildCameraArgs({ url: 'lavfi:' }, OPT));
});

test('FrameAssembler: exact frames from arbitrary chunk boundaries, no tearing', () => {
  const size = 12;
  const frames = [];
  const fa = new FrameAssembler(size, (f) => frames.push(Buffer.from(f)));
  const stream = Buffer.alloc(size * 5 + 7);
  for (let i = 0; i < stream.length; i++) stream[i] = Math.floor(i / size) + 1;
  const cuts = [1, 5, 11, 12, 13, 30, 31, 32, 50, 60, 67];
  let prev = 0;
  for (const c of cuts) {
    fa.push(stream.subarray(prev, c));
    prev = c;
  }
  assert.equal(frames.length, 5);
  frames.forEach((f, i) => {
    assert.equal(f.length, size);
    assert.ok(f.every((b) => b === i + 1), `frame ${i} torn`);
  });
  assert.ok(fa.latest.every((b) => b === 5));
  // a chunk spanning several frames
  fa.reset();
  frames.length = 0;
  fa.push(Buffer.alloc(size * 3, 9));
  assert.equal(frames.length, 3);
  fa.clear();
  assert.equal(fa.latest, null);
});

test('LineTail keeps the last 20 redacted lines', () => {
  const t = new LineTail(20);
  for (let i = 0; i < 25; i++) t.push(Buffer.from(`line ${i}\n`));
  t.push(Buffer.from('rtsp://admin:Sekret99@127.0.0.1:554/x failed\npartial'));
  assert.equal(t.lines.length, 20);
  assert.equal(t.lines[0], 'line 6');
  assert.equal(t.last(), 'rtsp://admin:***@127.0.0.1:554/x failed');
});

// --------------------------------------------------------------------------
// CameraSource with a fake ffmpeg (a small node script). The "lavfi:" input
// selects its behaviour: stream | frames:N | silent | exit.

function makeFakeFfmpeg(dir) {
  const file = path.join(dir, 'fake-ffmpeg.mjs');
  fs.writeFileSync(
    file,
    `#!${process.execPath}
const args = process.argv.slice(2);
const input = args[args.indexOf('-i') + 1] || '';
const vf = args[args.indexOf('-vf') + 1] || '';
const m = /scale=w=(\\d+):h=(\\d+)/.exec(vf);
const size = m ? (+m[1]) * (+m[2]) * 3 / 2 : 12;
const [mode, n] = input.split(':');
process.stdout.on('error', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
const frame = (k) => Buffer.alloc(size, k & 0xff);
const hang = () => setInterval(() => {}, 1000);
if (mode === 'silent') hang();
else if (mode === 'exit') { process.stderr.write('Connection to rtsp://admin:Sekret99@127.0.0.1:554/x failed\\n'); process.exit(1); }
else if (mode === 'frames') { let k = 0; const t = setInterval(() => { if (k >= +n) { clearInterval(t); hang(); return; } process.stdout.write(frame(++k)); }, 20); }
else { let k = 0; setInterval(() => { const f = frame(++k); process.stdout.write(f.subarray(0, 7)); process.stdout.write(f.subarray(7, size - 5)); process.stdout.write(f.subarray(size - 5)); }, 30); }
`,
    { mode: 0o755 },
  );
  fs.chmodSync(file, 0o755);
  return file;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-cam-'));
const FAKE = makeFakeFfmpeg(tmp);
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));

async function waitFor(fn, timeoutMs, what = 'condition') {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

function cam(url, opts = {}) {
  return new CameraSource({
    camera: { id: 'test', name: 'Test', url },
    w: 16,
    h: 8,
    fps: 15,
    ffmpegPath: FAKE,
    staleMs: 400,
    connectTimeoutMs: 5000,
    backoffMs: [100, 200],
    watchdogIntervalMs: 25,
    killGraceMs: 500,
    ...opts,
  });
}

function assertGone(pids) {
  const live = new Set(liveChildren().map((p) => p.pid));
  for (const pid of pids) {
    assert.ok(!live.has(pid), `pid ${pid} still tracked`);
    assert.throws(() => process.kill(pid, 0), /ESRCH/, `pid ${pid} still alive`);
  }
}

test('CameraSource: disabled when url is empty', async () => {
  const c = cam('');
  c.start();
  assert.equal(c.state().state, 'disabled');
  assert.equal(c.pid, null);
  assert.equal(c.latestFrame(), null);
  await c.stop();
  assert.equal(c.state().state, 'disabled');
});

test('CameraSource: connecting -> live, frames have tile size, stop kills ffmpeg', { timeout: 10000 }, async () => {
  const c = cam('lavfi:stream');
  const states = [];
  c.on('state', (s) => states.push(s));
  assert.equal(c.state().state, 'idle');
  c.start();
  assert.equal(c.state().state, 'connecting');
  await waitFor(() => c.state().state === 'live', 3000, 'live');
  const f = c.latestFrame();
  assert.equal(f.length, 16 * 8 * 1.5);
  assert.ok(f.every((b) => b === f[0]), 'frame must be uniform (no tearing)');
  assert.ok(c.frameAgeMs() < 400);
  const st = c.state();
  assert.deepEqual(Object.keys(st).sort(), ['error', 'id', 'lastFrameAgeMs', 'name', 'restarts', 'slot', 'state']);
  assert.equal(st.restarts, 0);
  const pids = c.pids;
  await c.stop();
  assert.equal(c.state().state, 'idle');
  assert.equal(c.latestFrame(), null);
  assertGone(pids);
  assert.deepEqual(states.slice(0, 2), ['connecting', 'live']);
});

test('CameraSource: live -> stale when frames stop', { timeout: 10000 }, async () => {
  const c = cam('lavfi:frames:3');
  c.start();
  await waitFor(() => c.state().state === 'live', 3000, 'live');
  await waitFor(() => c.state().state === 'stale', 3000, 'stale');
  assert.ok(c.frameAgeMs() >= 400);
  const pids = c.pids;
  await c.stop();
  assertGone(pids);
});

test('CameraSource: watchdog SIGKILLs a camera without frames and restarts it', { timeout: 10000 }, async () => {
  const c = cam('lavfi:silent', { connectTimeoutMs: 300 });
  c.start();
  await waitFor(() => c.state().restarts >= 2, 4000, 'two restarts');
  assert.ok(c.pids.length >= 3);
  assert.match(c.state().error || '', /brak obrazu po 0 s|restart ffmpeg/);
  const pids = c.pids;
  await c.stop();
  assertGone(pids);
});

test('CameraSource: exit -> offline, backoff restart, redacted stderr in error', { timeout: 10000 }, async () => {
  const c = cam('lavfi:exit', { backoffMs: [150, 300] });
  c.start();
  await waitFor(() => c.state().state === 'offline', 2000, 'offline');
  const err = c.state().error;
  // the camera address is removed entirely (not just its password) from what view clients see
  assert.ok(err.includes('Connection to <adres kamery> failed'), err);
  assert.ok(!err.includes('Sekret99'));
  assert.ok(!err.includes('rtsp://'), err);
  assert.ok(err.includes('ffmpeg zakończył pracę'));
  const t0 = Date.now();
  await waitFor(() => c.state().restarts >= 1, 2000, 'first restart');
  assert.ok(Date.now() - t0 >= 80, 'restart must wait for the backoff');
  await waitFor(() => c.state().restarts >= 3, 3000, 'more restarts');
  const pids = c.pids;
  await c.stop();
  const r = c.state().restarts;
  await new Promise((res) => setTimeout(res, 400));
  assert.equal(c.state().restarts, r, 'no restart after stop');
  assert.equal(c.state().state, 'idle');
  assertGone(pids);
});

test('CameraSource: missing ffmpeg binary is reported and retried', { timeout: 10000 }, async () => {
  const c = cam('lavfi:stream', { ffmpegPath: path.join(tmp, 'no-such-ffmpeg') });
  c.start();
  await waitFor(() => c.state().restarts >= 1, 2000, 'retry');
  assert.match(c.state().error || '', /Nie można uruchomić ffmpeg: ENOENT/);
  await c.stop();
});

test('real ffmpeg: lavfi camera argv produces exact red tiles', { timeout: 15000, skip: !HAVE_FFMPEG && 'ffmpeg not found' }, async () => {
  const w = 320;
  const h = 180;
  const size = w * h * 1.5;
  const args = buildCameraArgs({ url: 'lavfi:color=c=red:s=640x360:r=15' }, { w, h, fps: 15 });
  const proc = spawn(FFMPEG, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const frames = [];
  const fa = new FrameAssembler(size, (f) => frames.push(Buffer.from(f)));
  proc.stdout.on('data', (c) => fa.push(c));
  await waitFor(() => frames.length >= 2, 10000, 'two frames');
  proc.kill('SIGKILL');
  await new Promise((r) => proc.once('exit', r));
  const avg = averageColor(frames[1], w, h, { x: 0, y: 0, w, h });
  assert.ok(Math.abs(avg.y - 81) < 4 && Math.abs(avg.u - 90) < 4 && Math.abs(avg.v - 240) < 4, JSON.stringify(avg));
});

test('real ffmpeg: file: input loops a local clip and letterboxes it', { timeout: 20000, skip: !HAVE_FFMPEG && 'ffmpeg not found' }, async () => {
  const clip = path.join(tmp, 'clip 4x3.mp4');
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=15:d=0.4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip], { timeout: 15000 });
  assert.equal(r.status, 0, String(r.stderr));
  const w = 320;
  const h = 180;
  const size = w * h * 1.5;
  const proc = spawn(FFMPEG, buildCameraArgs({ url: `file:${clip}` }, { w, h, fps: 15 }), { stdio: ['ignore', 'pipe', 'pipe'] });
  const frames = [];
  const fa = new FrameAssembler(size, (f) => frames.push(Buffer.from(f)));
  proc.stdout.on('data', (c) => fa.push(c));
  // 0.4 s clip at 15 fps = 6 frames; more than that proves -stream_loop -1
  await waitFor(() => frames.length >= 10, 15000, 'looped frames');
  proc.kill('SIGKILL');
  await new Promise((res) => proc.once('exit', res));
  const f = frames[9];
  // 4:3 into 16:9 -> 240x180 picture centred, black bars of 40 px left/right
  const centre = averageColor(f, w, h, { x: 120, y: 60, w: 80, h: 60 });
  const bar = averageColor(f, w, h, { x: 0, y: 0, w: 32, h: 180 });
  assert.ok(Math.abs(centre.y - 41) < 5 && Math.abs(centre.u - 240) < 6, `centre ${JSON.stringify(centre)}`);
  assert.ok(Math.abs(bar.y - 16) < 4 && Math.abs(bar.u - 128) < 4, `bar ${JSON.stringify(bar)}`);
});

test('camera stderr: the configured URL (any password form) never reaches state().error', { timeout: 5000 }, async () => {
  const { scrubCameraUrl, LineTail, CAMERA_URL_PLACEHOLDER } = await import('../src/mosaic/camera.js');
  // a password with an unencoded '/' defeats every generic URL pattern: the exact URL is removed first
  const url = 'rtsp://localhost:Se/cr3t@127.0.0.1:1/stream';
  const line = `[in#0 @ 0x1] Error opening input file ${url}.`;
  const out = scrubCameraUrl(line, url);
  assert.equal(out, `[in#0 @ 0x1] Error opening input file ${CAMERA_URL_PLACEHOLDER}.`);
  assert.ok(!out.includes('cr3t'));
  // other URL spellings ffmpeg may print are removed by the generic pattern
  assert.ok(!scrubCameraUrl('rtsp://admin:x@10.0.0.1/a?b=1: Server returned 401', url).includes('rtsp://'));
  // LineTail scrubs and redacts BEFORE cutting at 500 chars (a URL across the cut cannot escape)
  const tail = new LineTail(5, (l) => scrubCameraUrl(l, url));
  tail.add('x'.repeat(480) + url);
  assert.ok(!tail.text().includes('cr3t'), tail.text());
  assert.ok(!tail.text().includes('Se/'), tail.text());
  const plain = new LineTail(5);
  plain.add('y'.repeat(480) + 'rtsp://admin:LongSecretPassword@127.0.0.1/s');
  assert.ok(!plain.text().includes('LongSec'), `redaction runs on the whole line: ${plain.text().slice(470)}`);
});
