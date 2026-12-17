import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildEncoderArgs, buildSnapshotArgs, encoderPresetArgs, teeSpec } from '../src/mosaic/encoder.js';
import { createCanvas } from '../src/mosaic/compositor.js';

const FFMPEG = process.env.FFMPEG_PATH || (fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
const HAVE_FFMPEG = spawnSync(FFMPEG, ['-version'], { stdio: 'ignore' }).status === 0;

const M = {
  width: 1920,
  height: 1080,
  fps: 15,
  encoder: 'libx264',
  bitrateKbps: 4000,
  segmentSec: 1,
  listSize: 5,
  extraEncoderArgs: [],
  vaapiDevice: '/dev/dri/renderD128',
};
const DIR = '/tmp/domofon-hls-8090';
const HEAD = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
const INPUT = ['-use_wallclock_as_timestamps', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', '1920x1080', '-framerate', '15', '-i', 'pipe:0'];
const TEE =
  '[f=hls:hls_time=1:hls_list_size=5:hls_flags=delete_segments+omit_endlist+independent_segments+temp_file+discont_start:hls_allow_cache=0:' +
  'hls_start_number_source=epoch:hls_segment_filename=/tmp/domofon-hls-8090/seg_%06d.ts]/tmp/domofon-hls-8090/index.m3u8|' +
  '[f=mpegts:mpegts_flags=resend_headers:pat_period=3600:sdt_period=3600]pipe:1';
const OUT = (extra = []) => ['-an', '-fps_mode', 'cfr', '-r', '15', '-force_key_frames', 'expr:gte(t,n_forced*1)', ...extra, '-f', 'tee', '-map', '0:v', TEE];

test('libx264 argv matches the contract exactly', () => {
  assert.deepEqual(buildEncoderArgs(M, DIR), [
    ...HEAD,
    ...INPUT,
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'main', '-level', '4.0', '-pix_fmt', 'yuv420p',
    '-g', '15', '-keyint_min', '15', '-sc_threshold', '0', '-b:v', '4000k', '-maxrate', '5000k', '-bufsize', '4000k',
    ...OUT(),
  ]);
});

test('tee spec', () => {
  assert.equal(teeSpec(M, DIR), TEE);
  const s = teeSpec({ ...M, segmentSec: 2, listSize: 6 }, '/x');
  assert.ok(s.startsWith('[f=hls:hls_time=2:hls_list_size=6:'));
  assert.ok(s.includes('hls_segment_filename=/x/seg_%06d.ts]/x/index.m3u8|'));
});

test('tee spec: segment numbers continue above a given start number (encoder restarts)', () => {
  const s = teeSpec(M, DIR, 1795300042);
  assert.ok(s.includes(':start_number=1795300042:'), s);
  assert.ok(!s.includes('hls_start_number_source'), 'an explicit start number replaces the epoch source');
  assert.ok(s.includes('+discont_start'), 'a new encoder marks a discontinuity');
  assert.equal(buildEncoderArgs(M, DIR, { startNumber: 7 }).at(-1), teeSpec(M, DIR, 7));
  for (const bad of [-1, 1.5, NaN, null, undefined, '12']) assert.ok(teeSpec(M, DIR, bad).includes('hls_start_number_source=epoch'), String(bad));
});

test('tee spec: live.ts gets PAT/PMT only at keyframes (no 0.1 s PAT, so clients start at an IDR)', () => {
  const ts = teeSpec(M, DIR).split('|')[1];
  assert.equal(ts, '[f=mpegts:mpegts_flags=resend_headers:pat_period=3600:sdt_period=3600]pipe:1');
});

test('presets: videotoolbox, v4l2m2m, qsv', () => {
  assert.deepEqual(encoderPresetArgs({ ...M, encoder: 'videotoolbox' }), [
    '-c:v', 'h264_videotoolbox', '-realtime', '1', '-profile:v', 'main', '-g', '15', '-b:v', '4000k',
  ]);
  assert.deepEqual(encoderPresetArgs({ ...M, encoder: 'v4l2m2m' }), ['-c:v', 'h264_v4l2m2m', '-pix_fmt', 'yuv420p', '-g', '15', '-b:v', '4000k']);
  assert.deepEqual(encoderPresetArgs({ ...M, encoder: 'qsv' }), ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-g', '15', '-b:v', '4000k']);
  assert.deepEqual(buildEncoderArgs({ ...M, encoder: 'videotoolbox' }, DIR), [
    ...HEAD, ...INPUT, '-c:v', 'h264_videotoolbox', '-realtime', '1', '-profile:v', 'main', '-g', '15', '-b:v', '4000k', ...OUT(),
  ]);
});

test('vaapi puts -vaapi_device before -i and uploads frames', () => {
  const args = buildEncoderArgs({ ...M, encoder: 'vaapi', vaapiDevice: '/dev/dri/renderD129' }, DIR);
  assert.deepEqual(args, [
    ...HEAD, '-vaapi_device', '/dev/dri/renderD129', ...INPUT,
    '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-g', '15', '-b:v', '4000k', ...OUT(),
  ]);
  assert.ok(args.indexOf('-vaapi_device') < args.indexOf('-i'));
});

test('G and maxrate follow fps, segmentSec and bitrate', () => {
  const args = buildEncoderArgs({ ...M, fps: 25, segmentSec: 2, bitrateKbps: 2500 }, DIR);
  assert.equal(args[args.indexOf('-g') + 1], '50');
  assert.equal(args[args.indexOf('-keyint_min') + 1], '50');
  assert.equal(args[args.indexOf('-maxrate') + 1], '3125k');
  assert.equal(args[args.indexOf('-force_key_frames') + 1], 'expr:gte(t,n_forced*2)');
  assert.equal(args[args.indexOf('-r') + 1], '25');
  assert.equal(args[args.indexOf('-framerate') + 1], '25');
});

test('extraEncoderArgs go right before -f tee', () => {
  const args = buildEncoderArgs({ ...M, extraEncoderArgs: ['-threads', '2'] }, DIR);
  assert.deepEqual(args.slice(-7), ['-threads', '2', '-f', 'tee', '-map', '0:v', TEE]);
});

test('hlsDir with tee-special characters is rejected; trailing slash removed', () => {
  assert.throws(() => buildEncoderArgs(M, '/tmp/a:b'));
  assert.throws(() => buildEncoderArgs(M, '/tmp/a|b'));
  assert.throws(() => buildEncoderArgs(M, '/tmp/[a]'));
  assert.equal(buildEncoderArgs(M, '/tmp/x/').at(-1), teeSpec(M, '/tmp/x'));
});

test('snapshot argv', () => {
  assert.deepEqual(buildSnapshotArgs(1920, 1080), [
    ...HEAD, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', '1920x1080', '-i', 'pipe:0',
    '-frames:v', '1', '-vf', 'scale=960:-2', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2', 'pipe:1',
  ]);
});

test('real ffmpeg accepts the exact encoder argv (HLS files + TS on stdout)', { timeout: 30000, skip: !HAVE_FFMPEG && 'ffmpeg not found' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-enc-'));
  try {
    const m = { ...M, width: 320, height: 180, bitrateKbps: 500 };
    const frame = createCanvas(320, 180);
    const input = Buffer.concat(Array.from({ length: 45 }, () => frame)); // 3 s at 15 fps
    const r = spawnSync(FFMPEG, buildEncoderArgs(m, dir), { input, timeout: 25000, maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0, String(r.stderr));
    const playlist = fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf8');
    assert.match(playlist, /#EXTM3U/);
    assert.match(playlist, /#EXT-X-INDEPENDENT-SEGMENTS/);
    assert.match(playlist, /seg_\d{6,}\.ts/);
    assert.match(playlist, /#EXT-X-MEDIA-SEQUENCE:\d{10,}/, "numbers start at the epoch second");
    assert.ok(!/#EXT-X-ENDLIST/.test(playlist), 'omit_endlist');
    assert.ok(r.stdout.length > 188 && r.stdout.length % 188 === 0, `TS stdout ${r.stdout.length}`);
    assert.equal(r.stdout[0], 0x47);
    // snapshot argv works on the same frame
    const s = spawnSync(FFMPEG, buildSnapshotArgs(320, 180), { input: frame, timeout: 10000 });
    assert.equal(s.status, 0, String(s.stderr));
    assert.equal(s.stdout[0], 0xff);
    assert.equal(s.stdout[1], 0xd8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
