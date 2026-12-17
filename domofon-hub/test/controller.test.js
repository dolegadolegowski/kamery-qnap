import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Controller, CMD_TIMEOUT_MSG } from '../src/core/controller.js';
import { HomebridgeUiGate } from '../src/integrations/gate-homebridge-ui.js';
import { startMockHomebridgeUi, makeGarageService } from './mocks/homebridge-ui.js';
import { normalizeConfig, VERSION } from '../src/config.js';
import { createBus } from '../src/events.js';
import { registerSecret } from '../src/log.js';

// ---------------------------------------------------------------- fakes (DESIGN.md section 5 interfaces)

const TOKEN = 'controller-test-token-0123456789';

function makeCfg(over = {}) {
  return normalizeConfig({
    server: { token: TOKEN, port: 0 },
    cameras: [
      { id: 'furtka', name: 'Furtka', url: 'lavfi:color=c=red' },
      { id: 'brama', name: 'Brama wjazdowa', url: 'lavfi:color=c=green' },
      { id: 'drzwi', name: 'Drzwi wejściowe', url: '' },
    ],
    hikvision: { host: '127.0.0.1', port: 1, username: 'admin', password: 'never-used-1' },
    door: { type: 'hikvision' },
    gate: { type: 'homebridge-ui', homebridgeUi: { url: 'http://127.0.0.1:1', username: 'u', password: 'never-used-2' } },
    ring: { cooldownSec: 25, sources: [{ type: 'hikvision-callstatus' }, { type: 'webhook' }] },
    tv: { host: '127.0.0.1' },
    ...over,
  });
}

class FakePipeline extends EventEmitter {
  constructor() {
    super();
    this.calls = [];
    this.running = false;
    this.throwOnStart = false;
  }
  start(reason) {
    this.calls.push(['start', reason]);
    if (this.throwOnStart) throw new Error('boom');
    this.running = true;
    this.emit('state');
    return Promise.resolve();
  }
  stop(reason) {
    this.calls.push(['stop', reason]);
    this.running = false;
    return Promise.resolve();
  }
  touch() {}
  isRunning() {
    return this.running;
  }
  state() {
    return {
      running: this.running,
      mode: 'on-demand',
      startedAt: this.running ? 1 : null,
      reason: 'x',
      lastAccessAgoMs: 5,
      encoder: 'libx264',
      width: 1920,
      height: 1080,
      fps: 15,
      tsClients: 0,
      error: null,
      cameras: [
        { id: 'furtka', name: 'Furtka', slot: 0, state: this.running ? 'live' : 'idle', lastFrameAgeMs: 10, restarts: 0, error: null },
        { id: 'brama', name: 'Brama wjazdowa', slot: 1, state: this.running ? 'connecting' : 'idle', lastFrameAgeMs: null, restarts: 2, error: 'x' },
        { id: 'drzwi', name: 'Drzwi wejściowe', slot: 2, state: 'disabled', lastFrameAgeMs: null, restarts: 0, error: null },
      ],
    };
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

class FakeDoor {
  constructor() {
    this.type = 'hikvision';
    this.calls = 0;
    this.impl = async () => ({ ok: true, ms: 5 });
  }
  open() {
    this.calls++;
    return this.impl();
  }
  state() {
    return { type: 'hikvision', error: null };
  }
}

class FakeGate {
  constructor() {
    this.calls = [];
    this.current = 'closed';
    this.getStateCalls = 0;
  }
  async open() {
    this.calls.push('open');
    return { ok: true, state: 'opening', sent: 'TargetDoorState=0' };
  }
  async close() {
    this.calls.push('close');
    return { ok: true, state: 'closing' };
  }
  async toggle() {
    this.calls.push('toggle');
    return { ok: true };
  }
  async getState() {
    this.getStateCalls++;
    return this.current;
  }
  describe() {
    return ['Brama'];
  }
  state() {
    return { type: 'homebridge-ui', accessory: 'Brama', resolved: true, error: null };
  }
}

class FakeTv {
  constructor({ on = true } = {}) {
    this.on = on;
    this.isOnCalls = 0;
    this.launchCalls = 0;
  }
  async isOn() {
    this.isOnCalls++;
    return this.on;
  }
  async launchApp() {
    this.launchCalls++;
    return { ok: true, method: 'rest', ms: 42, visible: true };
  }
}

class FakeRingSource extends EventEmitter {
  constructor(type) {
    super();
    this.type = type;
    this.started = 0;
    this.stopped = 0;
    this._state = 'stopped';
  }
  start() {
    this.started++;
    this._state = 'running';
  }
  stop() {
    this.stopped++;
    this._state = 'stopped';
  }
  state() {
    return { type: this.type, state: this._state, lastStatus: 'idle', lastOkAt: 1, error: null };
  }
}

function setup(over = {}) {
  const cfg = over.cfg || makeCfg(over.cfgOver);
  const bus = createBus();
  const pipeline = new FakePipeline();
  const door = 'door' in over ? over.door : new FakeDoor();
  const gate = 'gate' in over ? over.gate : new FakeGate();
  const tv = 'tv' in over ? over.tv : new FakeTv();
  const ringSources = over.ringSources || [new FakeRingSource('hikvision-callstatus'), new FakeRingSource('webhook')];
  const notified = [];
  const notify = over.notify || { onRing: (p) => notified.push(p) };
  const events = { ring: [], action: [], changed: 0 };
  bus.on('ring', (e) => events.ring.push(e));
  bus.on('action', (e) => events.action.push(e));
  bus.on('state-changed', () => events.changed++);
  const ctrl = new Controller({
    cfg,
    bus,
    pipeline,
    door,
    gate,
    tv,
    ringSources,
    notify,
    timing: { minIntervalMs: 3000, cmdTimeoutMs: 10000, ...(over.timing || {}) },
  });
  return { cfg, bus, pipeline, door, gate, tv, ringSources, notified, events, ctrl };
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- ring

test('ring: emits event, pre-warms the mosaic, launches the TV app, notifies', async () => {
  const { ctrl, events, pipeline, tv, notified } = setup();
  const t0 = Date.now();
  assert.equal(ctrl.ring('webhook'), true);
  assert.equal(events.ring.length, 1);
  assert.equal(events.ring[0].source, 'webhook');
  assert.ok(events.ring[0].at >= t0 && events.ring[0].at <= Date.now());
  assert.deepEqual(pipeline.calls[0], ['start', 'ring']);
  assert.equal(notified.length, 1);
  assert.deepEqual(notified[0], events.ring[0]);
  await tick(10);
  assert.equal(tv.isOnCalls, 1);
  assert.equal(tv.launchCalls, 1);
  const st = ctrl.state();
  assert.equal(st.ring.lastRingAt, events.ring[0].at);
  assert.deepEqual({ ...st.tv.lastLaunch, at: 0 }, { at: 0, ok: true, method: 'rest', ms: 42, error: null });
  assert.equal(st.tv.reachable, true);
});

test('ring: cooldown ignores repeated rings', async () => {
  const { ctrl, events, pipeline, tv } = setup({ cfgOver: { ring: { cooldownSec: 1, sources: [{ type: 'webhook' }] } } });
  assert.equal(ctrl.ring('webhook'), true);
  assert.equal(ctrl.ring('mqtt'), false);
  assert.equal(ctrl.ring('webhook'), false);
  assert.equal(events.ring.length, 1);
  assert.equal(pipeline.calls.length, 1);
  await tick(1050);
  assert.equal(ctrl.ring('mqtt'), true);
  assert.equal(events.ring.length, 2);
  assert.equal(events.ring[1].source, 'mqtt');
  await tick(10);
  assert.equal(tv.launchCalls, 2);
});

test('ring: TV off -> no launch, result recorded', async () => {
  const { ctrl, tv } = setup({ tv: new FakeTv({ on: false }) });
  ctrl.ring('webhook');
  await tick(10);
  assert.equal(tv.isOnCalls, 1);
  assert.equal(tv.launchCalls, 0);
  const ll = ctrl.state().tv.lastLaunch;
  assert.equal(ll.ok, false);
  assert.match(ll.error, /wyłączony/);
  assert.equal(ctrl.state().tv.reachable, false);
});

test('ring: launchOnRing=false or no TV -> no TV calls', async () => {
  const a = setup({ cfgOver: { tv: { host: '127.0.0.1', launchOnRing: false } } });
  assert.equal(a.ctrl.ring('webhook'), true);
  await tick(10);
  assert.equal(a.tv.isOnCalls, 0);
  const b = setup({ tv: null });
  assert.equal(b.ctrl.ring('webhook'), true);
  assert.equal(b.ctrl.state().tv.lastLaunch, null);
});

test('ring: errors in any step are never thrown', async () => {
  const tv = {
    isOn: async () => {
      throw new Error('net down');
    },
    launchApp: async () => ({ ok: true }),
  };
  const notify = {
    onRing: () => {
      throw new Error('notify broken');
    },
  };
  const { ctrl, pipeline, events } = setup({ tv, notify });
  pipeline.throwOnStart = true;
  assert.equal(ctrl.ring('webhook'), true);
  assert.equal(events.ring.length, 1);
  await tick(10);
  assert.equal(ctrl.state().tv.lastLaunch.ok, false);

  // a launchApp that rejects and a notifier that rejects
  const s2 = setup({
    tv: { isOn: async () => true, launchApp: async () => Promise.reject(new Error('x')) },
    notify: { onRing: () => Promise.reject(new Error('y')) },
  });
  assert.equal(s2.ctrl.ring('webhook'), true);
  await tick(10);
  assert.equal(s2.ctrl.state().tv.lastLaunch.ok, false);
  assert.equal(s2.ctrl.state().tv.lastLaunch.error, 'x');
});

test('ring: launchApp failure result is stored', async () => {
  const { ctrl } = setup({
    tv: { isOn: async () => true, launchApp: async () => ({ ok: false, error: 'Telewizor wymaga zezwolenia', code: 'TV_UNAUTHORIZED', method: 'ws', ms: 7 }) },
  });
  ctrl.ring('webhook');
  await tick(10);
  assert.deepEqual({ ...ctrl.state().tv.lastLaunch, at: 0 }, { at: 0, ok: false, method: 'ws', ms: 7, error: 'Telewizor wymaga zezwolenia' });
});

// ---------------------------------------------------------------- door

test('openDoor: success emits action and records lastResult', async () => {
  const { ctrl, events, door } = setup();
  const r = await ctrl.openDoor('api:127.0.0.1');
  assert.equal(r.ok, true);
  assert.equal(typeof r.ms, 'number');
  assert.equal(door.calls, 1);
  assert.equal(events.action.length, 1);
  const a = events.action[0];
  assert.deepEqual({ ...a, at: 0, ms: 0 }, { kind: 'door', cmd: 'open', ok: true, error: null, at: 0, source: 'api:127.0.0.1', ms: 0 });
  const lr = ctrl.state().door.lastResult;
  assert.equal(lr.ok, true);
  assert.equal(lr.source, 'api:127.0.0.1');
  assert.equal(lr.error, null);
  assert.equal(typeof lr.at, 'number');
  assert.equal(typeof lr.ms, 'number');
});

test('openDoor: busy lock (409) and 3 s minimum interval (429)', async () => {
  const { ctrl, door, events } = setup();
  const d = deferred();
  door.impl = () => d.promise;
  const first = ctrl.openDoor('a');
  assert.equal(ctrl.state().door.busy, true);
  const second = await ctrl.openDoor('b');
  assert.deepEqual(second, { ok: false, error: 'busy', code: 'BUSY' });
  d.resolve({ ok: true });
  assert.equal((await first).ok, true);
  assert.equal(ctrl.state().door.busy, false);
  const third = await ctrl.openDoor('c');
  assert.equal(third.ok, false);
  assert.equal(third.error, 'too-fast');
  assert.equal(third.code, 'TOO_FAST');
  assert.ok(third.retryAfterMs > 0 && third.retryAfterMs <= 3000);
  assert.equal(door.calls, 1);
  assert.equal(events.action.length, 1, 'rejected commands emit no action');
});

test('openDoor: rate limit expires', async () => {
  const { ctrl, door } = setup({ timing: { minIntervalMs: 80 } });
  assert.equal((await ctrl.openDoor('a')).ok, true);
  assert.equal((await ctrl.openDoor('a')).code, 'TOO_FAST');
  await tick(100);
  assert.equal((await ctrl.openDoor('a')).ok, true);
  assert.equal(door.calls, 2);
});

test('openDoor: timeout answers at once but keeps the device busy until the integration settles', async () => {
  const { ctrl, door, events } = setup({ timing: { cmdTimeoutMs: 60, minIntervalMs: 0 } });
  const d = deferred();
  let budget = null;
  door.impl = (b) => {
    budget = b;
    return d.promise;
  };
  door.open = function (b) {
    this.calls++;
    return this.impl(b);
  };
  const t0 = Date.now();
  const r = await ctrl.openDoor('a');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'TIMEOUT');
  assert.equal(r.error, CMD_TIMEOUT_MSG);
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(events.action[0].ok, false);
  assert.equal(ctrl.state().door.lastResult.error, CMD_TIMEOUT_MSG);
  // the integration got the command budget, and the timeout aborted it
  assert.ok(budget && budget.signal && typeof budget.deadline === 'number');
  assert.ok(budget.deadline - t0 <= 70);
  assert.equal(budget.signal.aborted, true);
  // still in flight: busy, a second command is refused (never two commands at once)
  assert.equal(ctrl.state().door.busy, true);
  assert.deepEqual(await ctrl.openDoor('b'), { ok: false, error: 'busy', code: 'BUSY' });
  assert.equal(door.calls, 1);
  d.resolve({ ok: true });
  await tick(5);
  assert.equal(ctrl.state().door.busy, false, 'released once the real promise settled');
  assert.equal((await ctrl.openDoor('c')).ok, true, 'the next command runs');
  assert.equal(door.calls, 2);
});

test('openDoor: an integration that never settles is released by the busyMaxMs safety net', async () => {
  const { ctrl, door } = setup({ timing: { cmdTimeoutMs: 40, minIntervalMs: 0, busyMaxMs: 120 } });
  door.impl = () => new Promise(() => {});
  assert.equal((await ctrl.openDoor('a')).code, 'TIMEOUT');
  assert.equal(ctrl.state().door.busy, true);
  await tick(150);
  assert.equal(ctrl.state().door.busy, false);
});

test('gate on a slow config-ui-x: no PUT is ever sent after the hub answered TIMEOUT', { timeout: 15000 }, async (t) => {
  const ui = await startMockHomebridgeUi({
    username: 'admin',
    password: 'hb-secret',
    accessories: [makeGarageService({ uniqueId: 'g1', name: 'Brama', current: 1, target: 1 })],
  });
  t.after(() => ui.close());
  ui.setDelay(350); // every request (login, accessories, GET state, PUT) takes 350 ms
  const gate = new HomebridgeUiGate({ url: ui.url, username: 'admin', password: 'hb-secret', accessory: 'Brama', mode: 'toggle', timeoutMs: 500 });
  const { ctrl } = setup({ gate, timing: { cmdTimeoutMs: 1000, minIntervalMs: 0, probeTimeoutMs: 3000 } });
  // toggle = login + accessories + GET state + PUT: ~1.4 s > 1 s budget
  const t0 = Date.now();
  const r = await ctrl.gate('toggle', 'tv');
  const answeredAt = Date.now();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'TIMEOUT');
  assert.ok(answeredAt - t0 <= 1200, `answered after ${answeredAt - t0} ms`);
  await tick(2000);
  const puts = ui.requests.filter((q) => q.method === 'PUT');
  assert.deepEqual(puts, [], 'the gate never moves after the TIMEOUT answer');
  assert.equal(ui.puts.length, 0);
  assert.equal(ctrl.state().gate.busy, false);

  // a PUT is only started when its whole timeout still fits: here it would not (1.05 s used of 1.2 s)
  const r2 = await (async () => {
    await tick(10);
    const g2 = new HomebridgeUiGate({ url: ui.url, username: 'admin', password: 'hb-secret', accessory: 'Brama', mode: 'toggle', timeoutMs: 500 });
    const s2 = setup({ gate: g2, timing: { cmdTimeoutMs: 1300, minIntervalMs: 0, probeTimeoutMs: 3000 } });
    return s2.ctrl.gate('toggle', 'tv');
  })();
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'TIMEOUT');
  await tick(1000);
  assert.equal(ui.requests.filter((q) => q.method === 'PUT').length, 0, 'not enough budget left for the PUT');
});

test('openDoor: integration errors keep their code and are redacted', async () => {
  registerSecret('SuperSecretDoorPw');
  const { ctrl, door } = setup({ timing: { minIntervalMs: 0 } });
  door.impl = async () => {
    const e = new Error('Bad password SuperSecretDoorPw rejected');
    e.code = 'AUTH';
    throw e;
  };
  const r = await ctrl.openDoor('a');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'AUTH');
  assert.ok(!r.error.includes('SuperSecretDoorPw'));
  door.impl = async () => ({ ok: false, error: 'DEVICE says no' });
  const r2 = await ctrl.openDoor('a');
  assert.deepEqual({ ...r2, ms: 0 }, { ok: false, ms: 0, error: 'DEVICE says no', code: 'DEVICE' });
});

test('openDoor: no door configured', async () => {
  const { ctrl } = setup({ door: null });
  assert.deepEqual(await ctrl.openDoor('a'), { ok: false, error: 'not-configured', code: 'NOT_CONFIGURED' });
  assert.equal(ctrl.state().door.type, 'none');
  assert.equal(ctrl.state().door.available, false);
});

// ---------------------------------------------------------------- gate

test('gate: commands, state from result and refresh after command', async () => {
  const { ctrl, gate, events } = setup({ timing: { minIntervalMs: 0 } });
  const r = await ctrl.gate('open', 'api:x');
  assert.equal(r.ok, true);
  assert.equal(r.state, 'opening');
  assert.deepEqual(gate.calls, ['open']);
  await tick(5);
  assert.equal(gate.getStateCalls, 1, 'state refreshed after the command');
  assert.equal(ctrl.state().gate.state, 'closed');
  gate.current = 'open';
  await ctrl.gate('toggle', 'tv');
  await tick(5);
  assert.equal(ctrl.state().gate.state, 'open');
  assert.deepEqual(gate.calls, ['open', 'toggle']);
  assert.equal(events.action.length, 2);
  assert.equal(events.action[1].kind, 'gate');
  assert.equal(events.action[1].cmd, 'toggle');
  assert.equal(ctrl.state().gate.lastResult.cmd, 'toggle');
  assert.deepEqual(await ctrl.gate('explode', 'x'), { ok: false, error: 'bad-command', code: 'BAD_COMMAND' });
});

test('gate and door have separate locks', async () => {
  const { ctrl, door } = setup();
  const d = deferred();
  door.impl = () => d.promise;
  const p = ctrl.openDoor('a');
  const g = await ctrl.gate('toggle', 'b');
  assert.equal(g.ok, true);
  d.resolve({ ok: true });
  await p;
  assert.equal((await ctrl.gate('toggle', 'b')).code, 'TOO_FAST');
});

test('door/gate switched off (hub 1.3.0): DISABLED at once, the integration is never called, the lock is never taken', async () => {
  const { ctrl, door, gate, events } = setup({ cfgOver: { door: { type: 'hikvision', enabled: false }, gate: { type: 'homebridge-ui', enabled: false, homebridgeUi: { url: 'http://127.0.0.1:1', username: 'u', password: 'never-used-2' } } } });
  assert.deepEqual(await ctrl.openDoor('a'), { ok: false, error: 'disabled', code: 'DISABLED' });
  assert.deepEqual(await ctrl.gate('open', 'a'), { ok: false, error: 'disabled', code: 'DISABLED' });
  assert.equal(door.calls, 0);
  assert.deepEqual(gate.calls, []);
  assert.equal(events.action.length, 0);
  const s = ctrl.state();
  assert.deepEqual([s.door.type, s.door.enabled, s.door.available, s.door.busy], ['hikvision', false, false, false]);
  assert.deepEqual([s.gate.type, s.gate.enabled, s.gate.available, s.gate.busy], ['homebridge-ui', false, false, false]);
});

test('gate: none configured', async () => {
  const { ctrl } = setup({ gate: null });
  assert.equal((await ctrl.gate('toggle', 'a')).code, 'NOT_CONFIGURED');
  assert.equal(ctrl.state().gate.type, 'none');
  assert.equal(ctrl.state().gate.available, false);
  assert.equal(ctrl.state().gate.state, 'unknown');
});

// ---------------------------------------------------------------- lifecycle

test('start subscribes ring sources; stop stops them and the pipeline', async () => {
  const { ctrl, ringSources, events, pipeline } = setup();
  ctrl.start();
  assert.deepEqual(ringSources.map((s) => s.started), [1, 1]);
  assert.equal(pipeline.calls.length, 0, 'on-demand: no start');
  ringSources[0].emit('ring', { status: 'ring' });
  assert.equal(events.ring.length, 1);
  assert.equal(events.ring[0].source, 'hikvision-callstatus');
  assert.equal(ctrl.state().ring.sources[0].state, 'running');
  await ctrl.stop();
  assert.deepEqual(ringSources.map((s) => s.stopped), [1, 1]);
  assert.deepEqual(pipeline.calls.at(-1), ['stop', 'shutdown']);
  ringSources[0].emit('ring', {});
  assert.equal(events.ring.length, 1, 'no ring after stop');
});

test('start in mode always starts the pipeline', async () => {
  const cfg = makeCfg({ mosaic: { mode: 'always' } });
  const { ctrl, pipeline } = setup({ cfg });
  ctrl.start();
  await tick(5);
  assert.deepEqual(pipeline.calls[0], ['start', 'always']);
  await ctrl.stop();
});

test('a throwing ring source does not break start()', async () => {
  const bad = new FakeRingSource('mqtt');
  bad.start = () => {
    throw new Error('nope');
  };
  const { ctrl, ringSources } = setup({ ringSources: [bad, new FakeRingSource('webhook')] });
  ctrl.start();
  assert.equal(ringSources[1].started, 1);
  await ctrl.stop();
});

// ---------------------------------------------------------------- state

test('state(): contract shape and JSON round trip', () => {
  const { ctrl } = setup();
  const s = ctrl.state();
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s);
  assert.deepEqual(Object.keys(s).sort(), ['cameras', 'displays', 'door', 'gate', 'mosaic', 'now', 'ring', 'startedAt', 'tv', 'version'].sort());
  assert.equal(s.version, VERSION);
  assert.ok(Math.abs(s.now - Date.now()) < 1000);
  assert.equal(s.cameras.length, 3);
  for (const c of s.cameras) {
    for (const k of ['id', 'name', 'slot', 'state', 'lastFrameAgeMs', 'restarts', 'error']) assert.ok(k in c, `camera.${k}`);
  }
  assert.deepEqual(
    s.cameras.map((c) => [c.id, c.slot, c.state]),
    [
      ['furtka', 0, 'idle'],
      ['brama', 1, 'idle'],
      ['drzwi', 2, 'disabled'],
    ],
  );
  for (const k of ['running', 'mode', 'startedAt', 'reason', 'lastAccessAgoMs', 'encoder', 'width', 'height', 'fps', 'tsClients', 'error']) {
    assert.ok(k in s.mosaic, `mosaic.${k}`);
  }
  for (const k of ['type', 'label', 'enabled', 'available', 'busy', 'lastResult']) assert.ok(k in s.door, `door.${k}`);
  for (const k of ['type', 'label', 'enabled', 'available', 'mode', 'confirm', 'busy', 'state', 'lastResult']) assert.ok(k in s.gate, `gate.${k}`);
  // hub 1.3.0: both configured, built and not switched off
  assert.deepEqual([s.door.enabled, s.door.available, s.gate.enabled, s.gate.available], [true, true, true, true]);
  for (const k of ['lastRingAt', 'cooldownSec', 'sources']) assert.ok(k in s.ring, `ring.${k}`);
  for (const k of ['host', 'appId', 'launchOnRing', 'reachable', 'lastLaunch']) assert.ok(k in s.tv, `tv.${k}`);
  assert.equal(s.door.label, 'Otwórz furtkę');
  assert.equal(s.gate.label, 'Brama');
  assert.equal(s.gate.state, 'unknown');
  assert.equal(s.tv.reachable, null);
  assert.equal(s.tv.lastLaunch, null);
  assert.deepEqual(s.ring.sources[0], { type: 'hikvision-callstatus', state: 'stopped', lastStatus: 'idle', error: null });
  assert.ok(!JSON.stringify(s).includes(TOKEN));
  assert.ok(!JSON.stringify(s).includes('never-used'));
});

test('pipeline state events become state-changed', () => {
  const { pipeline, events } = setup();
  const before = events.changed;
  pipeline.emit('state');
  assert.equal(events.changed, before + 1);
});

test('poke() refreshes TV reachability and gate state at most once per period', async () => {
  const { ctrl, tv, gate } = setup({ timing: { tvProbeMs: 60, gateRefreshMs: 60 } });
  ctrl.poke();
  ctrl.poke();
  await tick(10);
  assert.equal(tv.isOnCalls, 1);
  assert.equal(gate.getStateCalls, 1);
  assert.equal(ctrl.state().tv.reachable, true);
  assert.equal(ctrl.state().gate.state, 'closed');
  await tick(80);
  ctrl.poke();
  await tick(10);
  assert.equal(tv.isOnCalls, 2);
  assert.equal(gate.getStateCalls, 2);
});

test('nothing is polled while nobody watches; watch() detects silent state changes', async () => {
  const { ctrl, tv, ringSources, events } = setup({ timing: { tvProbeMs: 40, gateRefreshMs: 40, watchTickMs: 20 } });
  await tick(80);
  assert.equal(tv.isOnCalls, 0, 'no polling without watchers');
  const unwatch = ctrl.watch();
  await tick(5);
  assert.equal(tv.isOnCalls, 1);
  const before = events.changed;
  ringSources[0]._state = 'auth-failed'; // changes only through state()
  await tick(60);
  assert.ok(events.changed > before, 'state-changed emitted');
  const changedAfter = events.changed;
  await tick(60);
  assert.ok(events.changed - changedAfter <= 1, 'no spurious state-changed when nothing changes');
  assert.ok(tv.isOnCalls >= 2, 'probing continues while watched');
  unwatch();
  unwatch();
  const calls = tv.isOnCalls;
  await tick(100);
  assert.equal(tv.isOnCalls, calls, 'probing stops after unwatch');
});
