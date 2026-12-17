// mDNS discovery (DESIGN.md §12.3) and host.preventIdleSleep (§12.6) with fake binaries:
// `discovery.command` points at a fake dns-sd, and a fake `caffeinate` sits on a temp PATH.
// The real dns-sd / caffeinate are never started here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Discovery, mdnsArgv, isLoopbackBind, findExecutable, SERVICE_TYPE } from '../src/discovery.js';
import { IdleSleepPreventer } from '../src/host/power.js';
import { SupervisedProcess } from '../src/host/supervised.js';
import { memoryLogger } from '../src/log.js';
import { waitFor } from './mocks/util.js';
import { makeFakeBinDir, writeFakeDaemon, readLog, pidsFromLog, alive, killAll } from './mocks/fake-bin.js';

function fakeDaemon(t, name) {
  const fb = makeFakeBinDir(`domofon-${name}-`);
  const logFile = path.join(fb.dir, `${name}.log`);
  const modeFile = path.join(fb.dir, 'mode');
  const bin = writeFakeDaemon(fb.dir, name, { logFile, modeFile });
  t.after(() => {
    killAll(pidsFromLog(logFile)); // safety net: nothing may outlive the test
    fb.cleanup();
  });
  return { ...fb, bin, logFile, setMode: (m) => fs.writeFileSync(modeFile, m), lines: () => readLog(logFile), pids: () => pidsFromLog(logFile) };
}

// ---------------------------------------------------------------- argv

test('mdnsArgv: dns-sd on macOS, avahi-publish on Linux, command override with placeholders', (t) => {
  assert.deepEqual(mdnsArgv({ platform: 'darwin', title: 'Domofon', port: 8090 }).argv, [
    'dns-sd',
    '-R',
    'Domofon',
    '_domofon._tcp',
    'local',
    '8090',
    'v=1',
    'path=/api',
  ]);
  const none = mdnsArgv({ platform: 'linux', title: 'Domofon', port: 8090, envPath: '/nonexistent-dir' });
  assert.equal(none.argv, null);
  assert.match(none.reason, /avahi-publish/);
  const fb = makeFakeBinDir('domofon-avahi-');
  t.after(() => fb.cleanup());
  writeFakeDaemon(fb.dir, 'avahi-publish', { logFile: path.join(fb.dir, 'x.log') });
  assert.deepEqual(mdnsArgv({ platform: 'linux', title: 'Dom "A"', port: 1234, envPath: fb.dir }).argv, [
    path.join(fb.dir, 'avahi-publish'),
    '-s',
    'Dom "A"',
    '_domofon._tcp',
    '1234',
    'v=1',
    'path=/api',
  ]);
  assert.deepEqual(mdnsArgv({ platform: 'darwin', title: 'T', port: 5, command: ['/x', '-R', '{title}', '{type}', '{port}'] }).argv, ['/x', '-R', 'T', SERVICE_TYPE, '5']);
  assert.equal(mdnsArgv({ platform: 'win32', port: 1 }).argv, null);
  assert.equal(findExecutable('definitely-not-a-binary-domofon', fb.dir), null);
});

test('isLoopbackBind', () => {
  for (const b of ['127.0.0.1', '127.1.2.3', '::1', 'localhost', '[::1]']) assert.equal(isLoopbackBind(b), true, b);
  for (const b of ['0.0.0.0', '::', '', null, '203.0.113.5']) assert.equal(isLoopbackBind(b), false, String(b));
});

// ---------------------------------------------------------------- discovery

test('Discovery: spawns discovery.command with title/port, restarts it with backoff, kills it on stop', { timeout: 15000 }, async (t) => {
  const f = fakeDaemon(t, 'dns-sd');
  const log = memoryLogger('debug');
  const d = new Discovery({
    discovery: { mdns: true, command: [f.bin, '-R', '{title}', '{type}', 'local', '{port}', 'v=1', 'path=/api'] },
    title: 'Domofon Test',
    port: 43210,
    bind: '127.0.0.1', // loopback, but an explicit command is still run (tests)
    log,
    backoffMs: [100, 100],
    killGraceMs: 500,
  });
  d.start();
  d.start(); // idempotent
  await waitFor(() => f.lines().length >= 1, { timeoutMs: 3000, message: 'fake dns-sd started' });
  const [pid1, ...args] = f.lines()[0].split(' ');
  assert.equal(args.join(' '), '-R Domofon Test _domofon._tcp local 43210 v=1 path=/api');
  await waitFor(() => d.state().state === 'running' && d.pid === Number(pid1), { timeoutMs: 2000, message: 'state running' });
  assert.equal(d.state().via, 'command');

  // the child dies -> restarted after the backoff
  process.kill(Number(pid1), 'SIGKILL');
  await waitFor(() => f.lines().length >= 2, { timeoutMs: 3000, message: 'restarted' });
  const pid2 = Number(f.lines()[1].split(' ')[0]);
  assert.notEqual(pid2, Number(pid1));
  await waitFor(() => d.state().restarts === 1 && d.state().pid === pid2, { timeoutMs: 2000, message: 'restart counted' });

  await d.stop();
  assert.equal(alive(pid2), false, 'killed on stop');
  assert.equal(d.state().state, 'stopped');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(f.lines().length, 2, 'no restart after stop');
  assert.ok(f.pids().every((p) => !alive(p)));
});

test('Discovery: mdns false, loopback bind and missing binaries never spawn anything', async (t) => {
  const f = fakeDaemon(t, 'dns-sd');
  const off = new Discovery({ discovery: { mdns: false, command: [f.bin] }, port: 1 });
  off.start();
  assert.equal(off.state().state, 'disabled');
  const lo = new Discovery({ discovery: { mdns: true, command: null }, port: 1, bind: '127.0.0.1', platform: 'darwin' });
  lo.start();
  assert.equal(lo.state().state, 'unavailable');
  assert.match(lo.state().error, /lokalnie/);
  const lx = new Discovery({ discovery: { mdns: true }, port: 1, bind: '0.0.0.0', platform: 'linux', env: { PATH: '/nonexistent-dir' }, log: memoryLogger() });
  lx.start();
  assert.equal(lx.state().state, 'unavailable');
  await Promise.all([off.stop(), lo.stop(), lx.stop()]);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(f.lines().length, 0);
});

test('SupervisedProcess: a missing binary is retried with backoff and stop() ends it', async () => {
  const log = memoryLogger('debug');
  const p = new SupervisedProcess({ name: 'x', argv: ['/nonexistent/domofon-binary'], log, backoffMs: [30] });
  p.start();
  await waitFor(() => p.state().restarts >= 2, { timeoutMs: 2000, message: 'retries' });
  assert.equal(p.state().state, 'restarting');
  assert.match(p.state().error, /nie znaleziono programu/);
  await p.stop();
  const n = p.state().restarts;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(p.state().restarts, n);
  assert.equal(p.state().state, 'stopped');
  assert.equal(log.lines.filter((l) => l.includes('WARN')).length, 1, 'a missing binary is warned about once');
});

// ---------------------------------------------------------------- caffeinate

test('preventIdleSleep: fake caffeinate on PATH gets "-i -w <hub pid>", is restarted and killed on stop', { timeout: 15000 }, async (t) => {
  const f = fakeDaemon(t, 'caffeinate');
  const p = new IdleSleepPreventer({ enabled: true, platform: 'darwin', env: { ...process.env, PATH: f.envPath }, log: memoryLogger(), backoffMs: [100], killGraceMs: 500 });
  assert.deepEqual(p.argv(), ['caffeinate', '-i', '-w', String(process.pid)]);
  p.start();
  await waitFor(() => f.lines().length >= 1, { timeoutMs: 3000, message: 'caffeinate started' });
  const [pid1, ...args] = f.lines()[0].split(' ');
  assert.equal(args.join(' '), `-i -w ${process.pid}`);
  await waitFor(() => p.state().state === 'running', { timeoutMs: 2000, message: 'running' });
  assert.equal(p.childPid, Number(pid1));

  // caffeinate exits by itself (mode "exit" for the next start makes it exit at once a few times)
  f.setMode('exit');
  process.kill(Number(pid1), 'SIGTERM');
  await waitFor(() => p.state().restarts >= 2, { timeoutMs: 3000, message: 'restarted after exits' });
  f.setMode('run');
  await waitFor(() => p.state().state === 'running', { timeoutMs: 3000, message: 'running again' });
  const last = p.childPid;
  assert.ok(last && alive(last));

  await p.stop();
  assert.equal(alive(last), false);
  assert.equal(p.state().state, 'stopped');
  assert.ok(f.pids().every((x) => !alive(x)), 'no caffeinate left');
});

test('preventIdleSleep: disabled by default and a no-op outside macOS', async (t) => {
  const f = fakeDaemon(t, 'caffeinate');
  const env = { ...process.env, PATH: f.envPath };
  const off = new IdleSleepPreventer({ env });
  off.start();
  assert.equal(off.state().state, 'disabled');
  const log = memoryLogger('debug');
  const linux = new IdleSleepPreventer({ enabled: true, platform: 'linux', env, log });
  linux.start();
  assert.equal(linux.state().state, 'unsupported');
  assert.ok(log.lines.some((l) => l.includes('tylko na macOS')));
  await off.stop();
  await linux.stop();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(f.lines().length, 0);
});
