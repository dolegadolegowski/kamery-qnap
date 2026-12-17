// Displays (DESIGN.md §12.4): android-adb against a fake adb on a temp PATH, webhook against a
// local mock, samsung-tizen against the mock TV, and the controller's ring fan-out.
// Nothing here runs the real adb or contacts a LAN address.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { AdbDisplay, classifyAdbOutput, shellSafe, parseWakefulness, ADB_UNAUTHORIZED_MSG } from '../src/integrations/adb-display.js';
import { WebhookDisplay } from '../src/integrations/webhook-display.js';
import { createDisplays, SamsungTizenDisplay } from '../src/integrations/displays.js';
import { Controller, DISPLAY_OFF_MSG, DISPLAY_UNREACHABLE_MSG } from '../src/core/controller.js';
import { normalizeConfig } from '../src/config.js';
import { createBus } from '../src/events.js';
import { startMockTv } from './mocks/samsung-tv.js';
import { listen, closeServer, trackSockets } from './mocks/util.js';
import { makeFakeBinDir, writeFakeAdb, readLog } from './mocks/fake-bin.js';

function fakeAdb(t) {
  const fb = makeFakeBinDir('domofon-adb-');
  t.after(() => fb.cleanup());
  const logFile = path.join(fb.dir, 'adb.log');
  const modeFile = path.join(fb.dir, 'mode');
  writeFakeAdb(fb.dir, { logFile, modeFile });
  const adbHome = path.join(fb.dir, 'state', 'adb');
  return {
    ...fb,
    logFile,
    adbHome,
    setMode: (m) => fs.writeFileSync(modeFile, m),
    args: () => readLog(logFile).filter((l) => l.startsWith('ARGS ')).map((l) => l.slice(5)),
    envs: () => readLog(logFile).filter((l) => l.startsWith('ENV ')),
    // adbPath stays the default "adb": it is found on the temp PATH given to the display
    display: (over = {}) =>
      new AdbDisplay({ id: 'salon', name: 'Google TV salon', host: '127.0.0.1', port: 5555, adbHome, env: { ...process.env, PATH: fb.envPath }, ...over }),
  };
}

async function startHookSink(status = 200) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
  });
  const sockets = trackSockets(server);
  const port = await listen(server);
  return { port, hits, close: () => closeServer(server, sockets) };
}

// ---------------------------------------------------------------- android-adb

test('classifyAdbOutput and shellSafe', () => {
  assert.equal(classifyAdbOutput('adb: device unauthorized.\nThis adb server…').code, 'ADB_UNAUTHORIZED');
  assert.equal(classifyAdbOutput('failed to authenticate to 1.2.3.4:5555').code, 'ADB_UNAUTHORIZED');
  assert.equal(classifyAdbOutput('error: device offline').code, 'ADB_OFFLINE');
  assert.equal(classifyAdbOutput("error: device '1.2.3.4:5555' not found").code, 'ADB_NOT_CONNECTED');
  assert.equal(classifyAdbOutput("failed to connect to '1.2.3.4:5555': Connection refused").code, 'ADB_CONNECT');
  assert.equal(classifyAdbOutput('connected to 1.2.3.4:5555'), null);
  assert.equal(shellSafe('hikvision-callstatus'), 'hikvision-callstatus');
  assert.equal(shellSafe('x; reboot $(id) `id`'), 'x__reboot___id___id_');
  assert.equal(shellSafe(''), 'ring');
  assert.equal(shellSafe(undefined), 'ring');
});

test('android-adb: awake -> isOn true; connect once, exact argv; HOME/ADB_VENDOR_KEYS in state/adb', async (t) => {
  const f = fakeAdb(t);
  f.setMode('awake');
  const d = f.display();
  assert.equal(d.type, 'android-adb');
  assert.equal(await d.isOn(), true);
  assert.equal(await d.isOn(), true);
  assert.deepEqual(f.args(), ['connect 127.0.0.1:5555', '-s 127.0.0.1:5555 shell dumpsys power', '-s 127.0.0.1:5555 shell dumpsys power']);
  for (const e of f.envs()) assert.equal(e, `ENV HOME=${f.adbHome} KEYS=${f.adbHome}`);
  assert.equal(fs.statSync(f.adbHome).mode & 0o777, 0o700, 'the adb key directory is private');
  assert.deepEqual(d.state(), { type: 'android-adb', id: 'salon', host: '127.0.0.1', port: 5555, connected: true, error: null, code: null });
});

test('android-adb: asleep -> isOn false; launchApp sends am start with the contract arguments', async (t) => {
  const f = fakeAdb(t);
  f.setMode('asleep');
  const d = f.display();
  assert.equal(await d.isOn(), false, 'mWakefulness=Asleep');
  f.setMode('awake');
  const r = await d.launchApp({ source: 'hikvision-callstatus', at: 1 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.method, 'adb');
  assert.equal(typeof r.ms, 'number');
  assert.equal(
    f.args().at(-1),
    '-s 127.0.0.1:5555 shell am start -n pl.domofon.tv/.MainActivity -a pl.domofon.action.RING --activity-reorder-to-front --es source hikvision-callstatus',
  );
  assert.ok(!f.args().some((a) => a.includes('KEYCODE_WAKEUP')), 'no wake key without wakeIfOff');
});

test('android-adb: wakeIfOff sends KEYCODE_WAKEUP first and launches even when off', async (t) => {
  const f = fakeAdb(t);
  f.setMode('awake');
  const d = f.display({ wakeIfOff: true, component: 'pl.example.tv/.Ring', port: 5556 });
  assert.equal(d.launchWhenOff, true);
  const r = await d.launchApp({ source: 'mqtt' });
  assert.equal(r.ok, true);
  assert.deepEqual(f.args(), [
    'connect 127.0.0.1:5556',
    '-s 127.0.0.1:5556 shell input keyevent KEYCODE_WAKEUP',
    '-s 127.0.0.1:5556 shell am start -n pl.example.tv/.Ring -a pl.domofon.action.RING --activity-reorder-to-front --es source mqtt',
  ]);
});

test('android-adb: unauthorized -> ADB_UNAUTHORIZED with a Polish hint (connect and shell)', async (t) => {
  const f = fakeAdb(t);
  f.setMode('unauthorized');
  const d = f.display();
  assert.equal(await d.isOn(), false);
  assert.equal(d.state().code, 'ADB_UNAUTHORIZED');
  assert.equal(d.state().error, ADB_UNAUTHORIZED_MSG);
  const r = await d.launchApp({ source: 'webhook' });
  assert.deepEqual({ ok: r.ok, code: r.code, method: r.method }, { ok: false, code: 'ADB_UNAUTHORIZED', method: 'adb' });
  assert.match(r.error, /Zezwól na debugowanie/);
  // shell-level "device unauthorized" (connected earlier, then the TV revoked the key)
  f.setMode('awake');
  const d2 = f.display();
  assert.equal(await d2.isOn(), true);
  f.setMode('unauthorized');
  const r2 = await d2.launchApp({ source: 'webhook' });
  assert.equal(r2.code, 'ADB_UNAUTHORIZED');
});

test('android-adb: "Error" in am start output is a failure; connection refused; offline -> reconnect', async (t) => {
  const f = fakeAdb(t);
  f.setMode('error');
  const d = f.display();
  const r = await d.launchApp({ source: 'webhook' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'ADB_START_FAILED');
  assert.match(r.error, /does not exist/);

  f.setMode('refused');
  const d2 = f.display();
  assert.equal(await d2.isOn(), false);
  assert.equal(d2.state().code, 'ADB_CONNECT');

  f.setMode('awake');
  const d3 = f.display();
  assert.equal(await d3.isOn(), true);
  const before = f.args().length;
  f.setMode('offline-once');
  assert.equal(await d3.isOn(), true, 'offline -> adb disconnect + connect -> retry');
  assert.deepEqual(f.args().slice(before), [
    '-s 127.0.0.1:5555 shell dumpsys power',
    'disconnect 127.0.0.1:5555',
    'connect 127.0.0.1:5555',
    '-s 127.0.0.1:5555 shell dumpsys power',
  ]);
});

test('parseWakefulness and the new transport classification', () => {
  assert.equal(parseWakefulness('  mDirty=0x0\n  mWakefulness=Awake\n  mWakefulnessChanging=false'), 'Awake');
  assert.equal(parseWakefulness('  mWakefulnessChanging=false\n  mWakefulness=Dreaming'), 'Dreaming', 'mWakefulnessChanging is not the state');
  assert.equal(parseWakefulness('  mWakefulnessRaw=Dozing'), 'Dozing');
  assert.equal(parseWakefulness('POWER MANAGER'), null);
  assert.equal(parseWakefulness(undefined), null);
  assert.equal(classifyAdbOutput('error: closed').code, 'ADB_TRANSPORT');
  assert.equal(classifyAdbOutput("error: protocol fault (couldn't read status): Connection reset by peer").code, 'ADB_TRANSPORT');
  assert.equal(classifyAdbOutput("failed to connect to '1.2.3.4:5555': Connection reset by peer").code, 'ADB_CONNECT', 'a failed connect stays ADB_CONNECT');
});

test('android-adb: screensaver (Dreaming) counts as on and gets KEYCODE_WAKEUP before am start even without wakeIfOff; Asleep/Dozing are off', async (t) => {
  const f = fakeAdb(t);
  f.setMode('dreaming');
  const d = f.display();
  assert.equal(d.wakeIfOff, false);
  assert.deepEqual(await d.probe(), { on: true, state: 'on', wakefulness: 'Dreaming', reason: 'wygaszacz ekranu' });
  const r = await d.launchApp({ source: 'hikconnect-callstatus' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(f.args(), [
    'connect 127.0.0.1:5555',
    '-s 127.0.0.1:5555 shell dumpsys power',
    '-s 127.0.0.1:5555 shell input keyevent KEYCODE_WAKEUP',
    '-s 127.0.0.1:5555 shell am start -n pl.domofon.tv/.MainActivity -a pl.domofon.action.RING --activity-reorder-to-front --es source hikconnect-callstatus',
  ]);
  f.setMode('asleep');
  assert.deepEqual(await d.probe(), { on: false, state: 'off', wakefulness: 'Asleep', reason: 'mWakefulness=Asleep' });
  f.setMode('dozing');
  assert.equal((await d.probe()).state, 'off', 'Dozing (mWakefulnessRaw) is off');
  f.setMode('awake');
  assert.equal((await d.probe()).wakefulness, 'Awake');
  const n = f.args().length;
  assert.equal((await d.launchApp({ source: 'webhook' })).ok, true);
  assert.ok(!f.args().slice(n).some((a) => a.includes('KEYCODE_WAKEUP')), 'an awake TV gets no wake key without wakeIfOff');
});

test('controller + android-adb (wakeIfOff false): a TV in screensaver is launched on a ring; an asleep one is skipped as OFF', async (t) => {
  const f = fakeAdb(t);
  f.setMode('dreaming');
  const d = f.display();
  const lines = [];
  const log = { debug() {}, info: (m) => lines.push(`INFO ${m}`), warn: (m) => lines.push(`WARN ${m}`), error: (m) => lines.push(`ERROR ${m}`) };
  const ctrl = new Controller({ cfg: ctrlCfg(), bus: createBus(), log, displays: [d] });
  ctrl.ring('hikconnect-callstatus');
  await waitUntil(() => ctrl.state().displays[0].lastLaunch);
  const ll = ctrl.state().displays[0].lastLaunch;
  assert.equal(ll.ok, true, JSON.stringify(ll));
  assert.ok(f.args().some((a) => a.includes(' am start ')), 'am start was sent');
  assert.ok(!lines.some((l) => /wyłączony/.test(l)), lines.join('\n'));
  f.setMode('asleep');
  ctrl.ring('webhook');
  await waitUntil(() => ctrl.state().displays[0].lastLaunch.code === 'OFF');
  assert.ok(lines.some((l) => l === 'INFO Google TV salon: wyłączony (mWakefulness=Asleep) – pomijam uruchomienie aplikacji'), lines.join('\n'));
});

test('android-adb: a stale transport (shell hangs) is dropped with adb disconnect, connected again and the call repeated once', { timeout: 15000 }, async (t) => {
  const f = fakeAdb(t);
  f.setMode('awake');
  const d = f.display({ timeoutMs: 400 });
  assert.equal(await d.isOn(), true);
  const n = f.args().length;
  f.setMode('stale'); // the old transport hangs; `adb connect` alone would say "already connected"
  const t0 = Date.now();
  assert.equal(await d.isOn(), true, 'recovered within the same probe');
  assert.ok(Date.now() - t0 < 3000);
  assert.deepEqual(f.args().slice(n), [
    '-s 127.0.0.1:5555 shell dumpsys power',
    'disconnect 127.0.0.1:5555',
    'connect 127.0.0.1:5555',
    '-s 127.0.0.1:5555 shell dumpsys power',
  ]);
  assert.equal(d.state().connected, true);
  assert.equal(d.state().code, null);
  assert.ok(d.probeTimeoutMs >= 400 * 3 + d.probeCallMs * 2, 'the controller waits for connect + dumpsys + reconnect + dumpsys');
});

test('android-adb: "error: closed" on the wake key -> reconnect, the launch goes on; a transport that stays broken fails without am start', async (t) => {
  const f = fakeAdb(t);
  f.setMode('awake');
  const d = f.display({ wakeIfOff: true });
  assert.equal(await d.isOn(), true);
  const n = f.args().length;
  f.setMode('closed');
  const r = await d.launchApp({ source: 'webhook' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(f.args().slice(n), [
    '-s 127.0.0.1:5555 shell input keyevent KEYCODE_WAKEUP',
    'disconnect 127.0.0.1:5555',
    'connect 127.0.0.1:5555',
    '-s 127.0.0.1:5555 shell input keyevent KEYCODE_WAKEUP',
    '-s 127.0.0.1:5555 shell am start -n pl.domofon.tv/.MainActivity -a pl.domofon.action.RING --activity-reorder-to-front --es source webhook',
  ]);
  assert.equal(d.state().connected, true);

  f.setMode('closed-always');
  const m = f.args().length;
  const r2 = await d.launchApp({ source: 'webhook' });
  assert.deepEqual({ ok: r2.ok, code: r2.code }, { ok: false, code: 'ADB_TRANSPORT' });
  assert.ok(!f.args().slice(m).some((a) => a.includes(' am start ')), 'no am start over a broken transport');
  assert.equal(d.state().connected, false, 'the next call connects first');
  assert.equal(d.state().code, 'ADB_TRANSPORT');
  f.setMode('awake');
  const k = f.args().length;
  assert.equal(await d.isOn(), true);
  assert.equal(f.args()[k], 'connect 127.0.0.1:5555');
});

test('android-adb: a wake key that fails on the TV (input exits 1) does not stop am start', async (t) => {
  const f = fakeAdb(t);
  f.setMode('wake-error');
  const d = f.display({ wakeIfOff: true });
  const r = await d.launchApp({ source: 'webhook' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(f.args().at(-1).includes(' am start '));
});

test('android-adb: every call has a timeout and the hung adb is killed', { timeout: 10000 }, async (t) => {
  const f = fakeAdb(t);
  f.setMode('hang');
  const d = f.display({ timeoutMs: 300 });
  const t0 = Date.now();
  const r = await d.launchApp({ source: 'webhook' });
  assert.ok(Date.now() - t0 < 3000);
  assert.deepEqual({ ok: r.ok, code: r.code }, { ok: false, code: 'TIMEOUT' });
  assert.equal(await d.isOn(), false);
  assert.ok(d.probeTimeoutMs > 300 * 2, 'the controller waits long enough for connect + dumpsys');
});

test('android-adb: missing adb binary -> ADB_MISSING, never throws', async (t) => {
  const fb = makeFakeBinDir('domofon-noadb-');
  t.after(() => fb.cleanup());
  const d = new AdbDisplay({ host: '127.0.0.1', adbPath: path.join(fb.dir, 'no-such-adb'), adbHome: path.join(fb.dir, 'adb') });
  assert.equal(await d.isOn(), false);
  assert.equal(d.state().code, 'ADB_MISSING');
  const r = await d.launchApp({});
  assert.equal(r.code, 'ADB_MISSING');
});

// ---------------------------------------------------------------- webhook

test('webhook display: isOn true, launchApp sends the configured request verbatim', async (t) => {
  const sink = await startHookSink();
  t.after(() => sink.close());
  const d = new WebhookDisplay({
    id: 'ha',
    name: 'Home Assistant',
    method: 'POST',
    url: `http://127.0.0.1:${sink.port}/api/webhook/domofon?key=HookKey1`,
    headers: { Authorization: 'Bearer HookBearer2', 'Content-Type': 'application/json' },
    body: '{"cast":"salon"}',
  });
  assert.equal(d.type, 'webhook');
  assert.equal(await d.isOn(), true);
  const r = await d.launchApp({ source: 'webhook', at: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'webhook');
  assert.equal(r.status, 200);
  assert.equal(sink.hits.length, 1);
  assert.deepEqual(
    { method: sink.hits[0].method, url: sink.hits[0].url, auth: sink.hits[0].headers.authorization, body: sink.hits[0].body },
    { method: 'POST', url: '/api/webhook/domofon?key=HookKey1', auth: 'Bearer HookBearer2', body: '{"cast":"salon"}' },
  );
  assert.deepEqual(d.state(), { type: 'webhook', id: 'ha', error: null });
});

test('webhook display: HTTP 500 and connection errors come back as {ok:false}', async (t) => {
  const bad = await startHookSink(500);
  t.after(() => bad.close());
  const d = new WebhookDisplay({ url: `http://127.0.0.1:${bad.port}/x?key=HookKey3` });
  const r = await d.launchApp({});
  assert.deepEqual({ ok: r.ok, code: r.code, method: r.method }, { ok: false, code: 'HTTP', method: 'webhook' });
  assert.ok(!JSON.stringify(d.state()).includes('HookKey3'), 'state never shows the URL');
  const gone = new WebhookDisplay({ url: 'http://127.0.0.1:1/x', timeoutMs: 500 });
  const r2 = await gone.launchApp({});
  assert.equal(r2.ok, false);
  assert.ok(r2.code === 'NET' || r2.code === 'TIMEOUT', r2.code);
});

// ---------------------------------------------------------------- samsung-tizen + factory

test('createDisplays: one instance per cfg.displays entry; the tv block is the default display', async (t) => {
  const tv = await startMockTv({ appId: 'DomofonApp.Domofon', powerState: 'on' });
  t.after(() => tv.close());
  const base = {
    server: { token: 'displays-test-token-0123456789abc' },
    cameras: [{ url: '' }, { url: '' }, { url: '' }],
    door: { type: 'none' },
    gate: { type: 'none' },
    ring: { sources: [{ type: 'webhook' }] },
  };
  const legacy = createDisplays(normalizeConfig({ ...base, tv: { host: '127.0.0.1', restPort: tv.restPort, wsPort: tv.wsPort, wsScheme: 'ws' } }, { dir: '/tmp/x' }));
  assert.equal(legacy.length, 1);
  assert.ok(legacy[0] instanceof SamsungTizenDisplay);
  assert.deepEqual([legacy[0].id, legacy[0].type, legacy[0].name, legacy[0].launchOnRing], ['samsung', 'samsung-tizen', 'Samsung TV', true]);
  assert.equal(await legacy[0].isOn(), true);
  const r = await legacy[0].launchApp({ source: 'webhook' });
  assert.equal(r.ok, true);
  assert.equal(r.method, 'rest');
  assert.equal(tv.restLaunches.length, 1);

  const many = createDisplays(
    normalizeConfig(
      {
        ...base,
        displays: [
          { type: 'samsung-tizen', host: '127.0.0.1', restPort: tv.restPort },
          { type: 'android-adb', host: '127.0.0.1' },
          { type: 'webhook', url: 'http://127.0.0.1:1/x' },
        ],
      },
      { dir: '/tmp/x' },
    ),
  );
  assert.deepEqual(
    many.map((d) => [d.type, d.id]),
    [
      ['samsung-tizen', 'samsung'],
      ['android-adb', 'android-tv'],
      ['webhook', 'webhook'],
    ],
  );
  assert.deepEqual(createDisplays({ displays: [{ type: 'chromecast' }, null] }), []);
});

// ---------------------------------------------------------------- controller fan-out

function ctrlCfg(over = {}) {
  return normalizeConfig({
    server: { token: 'fanout-test-token-0123456789abcdef' },
    cameras: [{ url: '' }, { url: '' }, { url: '' }],
    door: { type: 'none' },
    gate: { type: 'none' },
    ring: { cooldownSec: 0, sources: [{ type: 'webhook' }] },
    ...over,
  });
}

function fakeDisplay(id, { type = 'webhook', on = true, delayMs = 0, result = { ok: true, method: 'fake' }, throws = false, launchOnRing = true, launchWhenOff = false } = {}) {
  const d = {
    id,
    type,
    name: id,
    launchOnRing,
    launchWhenOff,
    calls: [],
    isOnCalls: 0,
    async isOn() {
      d.isOnCalls++;
      if (throws) throw new Error(`${id} isOn exploded`);
      return on;
    },
    async launchApp(ctx) {
      d.calls.push({ ctx, at: Date.now() });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (throws) throw new Error(`${id} launch exploded`);
      return result;
    },
    state: () => ({ type, id, error: null }),
  };
  return d;
}

test('ring fan-out: every display in parallel; a slow or failing display never blocks the others', async () => {
  const slow = fakeDisplay('slow', { type: 'samsung-tizen', delayMs: 300, result: { ok: true, method: 'rest', ms: 300 } });
  const bad = fakeDisplay('bad', { throws: true });
  const fail = fakeDisplay('fail', { type: 'android-adb', result: { ok: false, method: 'adb', code: 'ADB_UNAUTHORIZED', error: 'nie zezwolono' } });
  const good = fakeDisplay('good');
  const off = fakeDisplay('off', { on: false });
  const quiet = fakeDisplay('quiet', { launchOnRing: false });
  const waker = fakeDisplay('waker', { on: false, launchWhenOff: true });
  const ctrl = new Controller({ cfg: ctrlCfg(), bus: createBus(), displays: [slow, bad, fail, good, off, quiet, waker] });
  const t0 = Date.now();
  assert.equal(ctrl.ring('webhook'), true);
  await new Promise((r) => setTimeout(r, 60));
  // the fast ones are done while the slow one is still launching
  const st = ctrl.state();
  const by = Object.fromEntries(st.displays.map((d) => [d.id, d]));
  assert.equal(by.good.lastLaunch.ok, true);
  assert.equal(by.slow.lastLaunch, null, 'slow display still running');
  assert.equal(good.calls.length, 1);
  assert.ok(good.calls[0].at - t0 < 50, 'the good display did not wait for the slow one');
  assert.deepEqual(good.calls[0].ctx.source, 'webhook');
  assert.equal(typeof good.calls[0].ctx.at, 'number');
  assert.equal(by.bad.lastLaunch.ok, false);
  assert.equal(by.bad.reachable, false, 'isOn() that throws counts as off');
  assert.deepEqual({ ...by.fail.lastLaunch, at: 0, ms: 0 }, { at: 0, ms: 0, ok: false, method: 'adb', error: 'nie zezwolono', code: 'ADB_UNAUTHORIZED' });
  assert.deepEqual({ ...by.off.lastLaunch, at: 0, ms: 0 }, { at: 0, ms: 0, ok: false, method: null, error: DISPLAY_OFF_MSG, code: 'OFF' });
  assert.equal(off.calls.length, 0, 'an off display is not launched');
  assert.equal(quiet.isOnCalls, 0, 'launchOnRing:false is skipped entirely');
  assert.equal(by.quiet.launchOnRing, false);
  assert.equal(waker.calls.length, 1, 'launchWhenOff launches although isOn() is false');
  await new Promise((r) => setTimeout(r, 350));
  const st2 = ctrl.state();
  const slow2 = st2.displays.find((d) => d.id === 'slow');
  assert.equal(slow2.lastLaunch.ok, true);
  assert.equal(slow2.lastLaunch.method, 'rest');
  // state().tv mirrors the first samsung-tizen display
  assert.deepEqual({ ...st2.tv.lastLaunch, at: 0 }, { at: 0, ok: true, method: 'rest', ms: 300, error: null });
  assert.equal(st2.tv.enabled, true);
  assert.deepEqual(Object.keys(st2.displays[0]).sort(), ['error', 'id', 'lastLaunch', 'launchOnRing', 'name', 'reachable', 'type']);
});

test('fan-out: a display that is still launching is not launched twice; reachability probing per display', async () => {
  const slow = fakeDisplay('slow', { delayMs: 150 });
  const ctrl = new Controller({ cfg: ctrlCfg(), bus: createBus(), displays: [slow], timing: { tvProbeMs: 40 } });
  ctrl.ring('a');
  ctrl.ring('b'); // cooldown 0 -> accepted, but the display is busy
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(slow.calls.length, 1);
  const n = slow.isOnCalls;
  await new Promise((r) => setTimeout(r, 50));
  ctrl.poke();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(slow.isOnCalls, n + 1);
  assert.equal(ctrl.state().displays[0].reachable, true);
});

test('no samsung-tizen display: state().tv keeps its shape with enabled:false', () => {
  const ctrl = new Controller({ cfg: ctrlCfg(), bus: createBus(), displays: [fakeDisplay('hook')] });
  const tv = ctrl.state().tv;
  assert.deepEqual(Object.keys(tv).sort(), ['appId', 'enabled', 'host', 'lastLaunch', 'launchOnRing', 'reachable']);
  assert.equal(tv.enabled, false);
  assert.equal(tv.lastLaunch, null);
  assert.equal(ctrl.state().displays.length, 1);
});

// ---------------------------------------------------------------- probe failure vs off

async function waitUntil(fn, ms = 5000) {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('waitUntil: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('samsung-tizen: one slow /api/v2/ answer is retried (the TV is on -> launched); standby is OFF without a retry; no answer twice is UNREACHABLE', { timeout: 20000 }, async (t) => {
  const tv = await startMockTv({ appId: 'DomofonApp.Domofon', powerState: 'on' });
  t.after(() => tv.close());
  const mk = () =>
    new SamsungTizenDisplay({ host: '127.0.0.1', restPort: tv.restPort, wsPort: tv.wsPort, wsScheme: 'ws', timings: { isOnTimeoutMs: 300, visibleTimeoutMs: 1500 } });
  const lines = [];
  const log = { debug() {}, info: (m) => lines.push(`INFO ${m}`), warn: (m) => lines.push(`WARN ${m}`), error: (m) => lines.push(`ERROR ${m}`) };

  // the REST service answers the first probe late (busy TV, first request after a long idle)
  tv.queueInfoDelay(600);
  const d = mk();
  assert.ok(d.probeTimeoutMs >= 300 * 2 + 250, 'the controller waits for both probes');
  const ctrl = new Controller({ cfg: ctrlCfg(), bus: createBus(), log, displays: [d] });
  ctrl.ring('hikconnect-callstatus');
  await waitUntil(() => ctrl.state().displays[0].lastLaunch);
  let ll = ctrl.state().displays[0].lastLaunch;
  assert.equal(ll.ok, true, JSON.stringify(ll));
  assert.equal(tv.restLaunches.length, 1, 'the launch POST was sent');
  assert.equal(tv.restRequests.filter((r) => r.method === 'GET' && r.url === '/api/v2/').length, 2, 'exactly one retry');

  // standby: the TV answered -> OFF at once, one probe, INFO
  tv.setPowerState('standby');
  const before = tv.restRequests.length;
  const p = await mk().probe();
  assert.deepEqual(p, { on: false, state: 'off', reason: 'PowerState=standby' });
  assert.equal(tv.restRequests.length - before, 1, 'no retry when the TV answered');

  // no answer at all (twice): UNREACHABLE with the reason, WARN, no POST
  tv.setPowerState('on');
  tv.setRestDown(true);
  const ctrl2 = new Controller({ cfg: ctrlCfg(), bus: createBus(), log, displays: [mk()] });
  ctrl2.ring('webhook');
  await waitUntil(() => ctrl2.state().displays[0].lastLaunch);
  ll = ctrl2.state().displays[0].lastLaunch;
  assert.equal(ll.code, 'UNREACHABLE');
  assert.ok(ll.error.startsWith(DISPLAY_UNREACHABLE_MSG), ll.error);
  assert.match(ll.error, /ponowna próba/);
  assert.equal(tv.restLaunches.length, 1, 'no POST to a TV that never answered');
  assert.ok(lines.some((l) => /^WARN Samsung TV: nie odpowiada \(.*\) – pomijam uruchomienie aplikacji$/.test(l)), lines.join('\n'));
  assert.equal(ctrl2.state().displays[0].reachable, false);
});

test('controller: a probe that throws or never settles is UNREACHABLE (WARN); isOn() false of a legacy display stays OFF; launchWhenOff launches either way', async () => {
  const thrower = fakeDisplay('thrower', { throws: true });
  const legacyOff = fakeDisplay('legacy', { on: false });
  const hung = { ...fakeDisplay('hung'), probeTimeoutMs: 50, isOn: () => new Promise(() => {}) };
  const richOff = { ...fakeDisplay('richoff'), probe: async () => ({ on: false, state: 'off', reason: 'PowerState=standby' }) };
  const richUnreach = { ...fakeDisplay('rich'), probe: async () => ({ on: false, state: 'unreachable', reason: 'ECONNRESET' }) };
  const waker = fakeDisplay('waker', { launchWhenOff: true });
  waker.probe = async () => ({ on: false, state: 'unreachable', reason: 'adb: TIMEOUT' });
  const lines = [];
  const log = { debug() {}, info: (m) => lines.push(`INFO ${m}`), warn: (m) => lines.push(`WARN ${m}`), error: (m) => lines.push(`ERROR ${m}`) };
  const ctrl = new Controller({ cfg: ctrlCfg(), bus: createBus(), log, displays: [thrower, legacyOff, hung, richOff, richUnreach, waker] });
  ctrl.ring('webhook');
  await new Promise((r) => setTimeout(r, 200));
  const by = Object.fromEntries(ctrl.state().displays.map((d) => [d.id, d.lastLaunch]));
  assert.equal(by.thrower.code, 'UNREACHABLE');
  assert.equal(by.legacy.code, 'OFF');
  assert.equal(by.legacy.error, DISPLAY_OFF_MSG);
  assert.equal(by.hung.code, 'UNREACHABLE');
  assert.match(by.hung.error, /brak odpowiedzi w ciągu 1 s/);
  assert.equal(by.richoff.code, 'OFF');
  assert.equal(by.rich.code, 'UNREACHABLE');
  assert.match(by.rich.error, /ECONNRESET/);
  assert.equal(by.waker.ok, true, 'launchWhenOff launches although the probe failed');
  assert.ok(lines.includes('INFO richoff: wyłączony (PowerState=standby) – pomijam uruchomienie aplikacji'), lines.join('\n'));
  assert.ok(lines.includes('WARN rich: nie odpowiada (ECONNRESET) – pomijam uruchomienie aplikacji'), lines.join('\n'));
  assert.ok(lines.includes('INFO waker: nie odpowiada (adb: TIMEOUT) – wybudzam i uruchamiam aplikację'), lines.join('\n'));
});
