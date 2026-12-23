// The camera panel's ECO/FAST switch: host/performance-file.js and MosaicPipeline.setMode()
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PerformanceFile } from '../src/host/performance-file.js';
import { MosaicPipeline } from '../src/mosaic/pipeline.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-perf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'performance.json');
}
const write = (file, mode) => fs.writeFileSync(file, JSON.stringify({ mode }));
const fakePipeline = () => ({ calls: [], setMode(m) { this.calls.push(m); return Promise.resolve(); } });

test('follows the file: missing -> config, fast, eco, damaged -> config', async (t) => {
  const file = tmpFile(t);
  const pipeline = fakePipeline();
  const p = new PerformanceFile({ file, pipeline, configMode: 'on-demand', pollMs: 10 });
  t.after(() => p.stop());
  await p.start();
  assert.deepEqual(pipeline.calls, ['on-demand']);
  write(file, 'fast');
  await sleep(60);
  assert.deepEqual(pipeline.calls, ['on-demand', 'always']);
  write(file, 'eco');
  await sleep(60);
  assert.deepEqual(pipeline.calls, ['on-demand', 'always', 'on-demand']);
  write(file, 'fast');
  await sleep(60);
  fs.writeFileSync(file, '{');
  await sleep(60);
  assert.equal(pipeline.calls.at(-1), 'on-demand');
});

test('fast is asserted again so a mosaic that went down comes back', async (t) => {
  const file = tmpFile(t);
  write(file, 'fast');
  const pipeline = fakePipeline();
  const p = new PerformanceFile({ file, pipeline, pollMs: 10, ensureMs: 40 });
  t.after(() => p.stop());
  await p.start();
  await sleep(150);
  assert.ok(pipeline.calls.length >= 2 && pipeline.calls.every((m) => m === 'always'));
  p.stop();
  const n = pipeline.calls.length;
  await sleep(80);
  assert.equal(pipeline.calls.length, n, 'nothing after stop()');
});

test('no file name (Mac, Docker): the pipeline is left alone', async () => {
  const pipeline = fakePipeline();
  await new PerformanceFile({ file: null, pipeline }).start();
  assert.deepEqual(pipeline.calls, []);
});

test('setMode starts, keeps and releases the mosaic', async () => {
  const mosaic = { width: 320, height: 180, fps: 5, mode: 'on-demand', idleStopSec: 60, encoder: 'libx264' };
  const pipeline = new MosaicPipeline({ mosaic, cameras: [] });
  const starts = [];
  pipeline.start = (why) => { starts.push(why); pipeline._desired = true; return Promise.resolve(); };
  await pipeline.setMode('on-demand');
  assert.deepEqual(starts, []);
  await pipeline.setMode('always');
  await pipeline.setMode('always');
  assert.deepEqual(starts, ['always'], 'started once while it is wanted');
  assert.equal(pipeline.state().mode, 'always');
  // eco: not stopped at once, the idle check does it when nobody watches
  const stops = [];
  pipeline.stop = (why) => stops.push(why);
  pipeline._running = true;
  pipeline._lastAccessAt = Date.now() - 3600000;
  pipeline._idleCheck();
  assert.deepEqual(stops, [], 'always: never idle');
  await pipeline.setMode('on-demand');
  pipeline._idleCheck();
  assert.deepEqual(stops, ['idle']);
  assert.throws(() => pipeline.setMode('turbo'));
  assert.equal(mosaic.mode, 'on-demand', 'the loaded configuration is not changed');
});

test('fast: a ring cuts the back-off of the encoder and the cameras short', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-ring-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const broken = path.join(dir, 'broken');
  fs.writeFileSync(broken, '');
  const ffmpeg = path.join(dir, 'ffmpeg');
  // fails at once while the file "broken" exists, then stays up like a real process
  fs.writeFileSync(ffmpeg, `#!/bin/sh\n[ -e "${broken}" ] && exit 1\nexec cat > /dev/null\n`, { mode: 0o755 });
  const mosaic = { width: 320, height: 180, fps: 5, mode: 'always', idleStopSec: 60, encoder: 'libx264', bitrateKbps: 300,
    hlsDir: path.join(dir, 'hls'), ffmpegPath: ffmpeg };
  const pipeline = new MosaicPipeline({ mosaic, cameras: [{ id: 'a', name: 'A', url: 'lavfi:color=c=red' }],
    encoderBackoffMs: [60000] });
  pipeline._cams[0].backoffMs = [60000];
  t.after(() => pipeline.stop('test-cleanup'));
  await pipeline.start('always');
  const until = async (cond) => { for (let i = 0; i < 100 && !cond(); i++) await sleep(50); return cond(); };
  assert.ok(await until(() => pipeline.state().encoderRetryAt && !pipeline._cams[0].pid), 'both failed and wait');
  fs.rmSync(broken);
  await pipeline.setMode('always');
  assert.equal(pipeline._enc, null, 'the periodic re-assert respects the back-off');
  await pipeline.start('ring');
  assert.ok(await until(() => pipeline._enc?.pid && pipeline._cams[0].pid), 'the ring tried both at once');
  const pids = [pipeline._enc.pid, pipeline._cams[0].pid];
  await pipeline.start('ring');
  assert.deepEqual([pipeline._enc.pid, pipeline._cams[0].pid], pids, 'a second ring touches nothing that works');
});
