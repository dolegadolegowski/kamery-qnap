// door.enabled / gate.enabled (hub 1.3.0; DESIGN.md §2/§3/§4, API.md "Control"): validation and the
// revision rule in config.js, publicConfig, the controller (DISABLED without touching the integration,
// state().door/gate.enabled/available), the HTTP API (404 DISABLED, /api/state, /api/config, SSE), the
// admin config API (patchable, effective value in GET, "true" is no change) and the CLI (`validate`,
// `status`, `check` against a hub started with startApp). Everything runs on fakes, temp files and
// 127.0.0.1 port 1 (never contacted: a refused command sends nothing); no real device is reached.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { normalizeConfig, publicConfig, configRevision, deviceEnabled, ConfigError, readConfigFile } from '../src/config.js';
import { Controller } from '../src/core/controller.js';
import { createHttpServer } from '../src/http/server.js';
import { ConfigAdmin, checkPatch, PatchError, maskConfig, PATCHABLE } from '../src/core/config-admin.js';
import { createBus } from '../src/events.js';
import { memoryLogger, silentLog } from '../src/log.js';
import { main as cliMain } from '../src/cli.js';
import { startApp } from '../src/main.js';

const T = { timeout: 30000 };
const TOKEN = 'btnvis-admin-token-0123456789abcdefg';
const VIEW = 'btnvis-view-token-0123456789abcdefgh';
const HIK_PW = 'Btnvis-Hik-Pass-31';
const HB_PW = 'Btnvis-Hb-Pass-32';
const DISABLED = { ok: false, error: 'disabled', code: 'DISABLED' };

const dirs = [];
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-btnvis-'));
  dirs.push(d);
  return d;
}
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

/** A config with both devices configured (nothing behind 127.0.0.1:1 is ever contacted here). */
function baseRaw(dir, { door = {}, gate = {}, ...extra } = {}) {
  return {
    server: { token: TOKEN, port: 0, bind: '127.0.0.1', publicUrl: 'http://127.0.0.1:18097' },
    cameras: [{ id: 'furtka', url: '' }, { id: 'brama', url: '' }, { id: 'drzwi', url: '' }],
    mosaic: { hlsDir: path.join(dir, 'hls') },
    hikvision: { host: '127.0.0.1', port: 1, username: 'admin', password: HIK_PW },
    door: { type: 'hikvision', doorNo: 1, ...door },
    gate: { type: 'homebridge-ui', homebridgeUi: { url: 'http://127.0.0.1:1', username: 'hb', password: HB_PW }, ...gate },
    ring: { sources: [{ type: 'webhook' }] },
    tv: { host: null, launchOnRing: false },
    clients: [{ id: 'viewer', kind: 'web', token: VIEW, scopes: ['view'] }],
    discovery: { mdns: false },
    host: { preventIdleSleep: false },
    ...extra,
  };
}
const norm = (raw) => normalizeConfig(raw, { dir: '/tmp/btnvis' });
const problemsOf = (raw) => {
  try {
    norm(raw);
    return [];
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return err.problems;
  }
};

// ------------------------------------------------------------------------------------ config

test('config: absent, null and true leave no key (same revision as before the flag); false is kept; other values are a Polish problem', () => {
  const plain = norm(baseRaw('/tmp/btnvis'));
  assert.equal('enabled' in plain.door, false, 'a config without the keys normalizes exactly as before 1.3.0');
  assert.equal('enabled' in plain.gate, false);
  assert.equal(deviceEnabled(plain.door), true);
  assert.equal(deviceEnabled(plain.gate), true);
  const rev = configRevision(plain);
  for (const v of [true, null, undefined]) {
    const c = norm(baseRaw('/tmp/btnvis', { door: { enabled: v }, gate: { enabled: v } }));
    assert.equal('enabled' in c.door, false, String(v));
    assert.equal('enabled' in c.gate, false, String(v));
    assert.equal(configRevision(c), rev, `enabled ${v} is the default: same revision`);
  }
  const off = norm(baseRaw('/tmp/btnvis', { door: { enabled: false } }));
  assert.equal(off.door.enabled, false);
  assert.equal(deviceEnabled(off.door), false);
  assert.equal('enabled' in off.gate, false);
  assert.notEqual(configRevision(off), rev);
  const gOff = norm(baseRaw('/tmp/btnvis', { gate: { enabled: false } }));
  assert.equal(gOff.gate.enabled, false);
  assert.notEqual(configRevision(gOff), configRevision(off));
  // the integration settings stay as they were
  assert.equal(off.door.type, 'hikvision');
  assert.equal(off.door.doorNo, 1);
  assert.equal(gOff.gate.type, 'homebridge-ui');
  assert.equal(gOff.gate.homebridgeUi.password, HB_PW);
  for (const bad of ['false', 0, 1, 'tak', {}, []]) {
    assert.deepEqual(problemsOf(baseRaw('/tmp/btnvis', { door: { enabled: bad } })), ['door.enabled: oczekiwano true lub false'], JSON.stringify(bad));
    assert.deepEqual(problemsOf(baseRaw('/tmp/btnvis', { gate: { enabled: bad } })), ['gate.enabled: oczekiwano true lub false'], JSON.stringify(bad));
  }
  // also with type none: the flag is validated, kept when false, and the device stays "not configured"
  const none = norm(baseRaw('/tmp/btnvis', { door: { type: 'none', enabled: false }, gate: { type: 'none' } }));
  assert.equal(none.door.enabled, false);
  assert.equal(deviceEnabled(undefined), true);
  assert.equal(deviceEnabled({}), true);
});

test('publicConfig: enabled = type set AND switch on; available the same value', () => {
  const pc = (o) => publicConfig(norm(baseRaw('/tmp/btnvis', o)));
  const on = pc();
  assert.deepEqual(on.door, { type: 'hikvision', label: 'Otwórz furtkę', enabled: true, available: true });
  assert.deepEqual(on.gate, { type: 'homebridge-ui', label: 'Brama', confirm: true, mode: 'toggle', enabled: true, available: true });
  const off = pc({ door: { enabled: false }, gate: { enabled: false } });
  assert.deepEqual([off.door.enabled, off.door.available, off.gate.enabled, off.gate.available], [false, false, false, false]);
  assert.equal(off.door.type, 'hikvision', 'the type is still reported');
  const none = pc({ door: { type: 'none' }, gate: { type: 'none', enabled: true } });
  assert.deepEqual([none.door.enabled, none.door.available, none.gate.enabled, none.gate.available], [false, false, false, false]);
});

// ------------------------------------------------------------------------------------ controller

function fakeDoor() {
  return {
    type: 'hikvision',
    calls: 0,
    async open() {
      this.calls++;
      return { ok: true };
    },
    state: () => ({ type: 'hikvision', error: null }),
  };
}

function fakeGate() {
  return {
    calls: [],
    stateCalls: 0,
    async toggle() {
      this.calls.push('toggle');
      return { ok: true };
    },
    async open() {
      this.calls.push('open');
      return { ok: true, state: 'opening' };
    },
    async close() {
      this.calls.push('close');
      return { ok: true };
    },
    async getState() {
      this.stateCalls++;
      return 'closed';
    },
    state: () => ({ type: 'homebridge-ui', accessory: 'Brama', resolved: true, kind: 'garage', error: null }),
  };
}

class FakePipeline extends EventEmitter {
  start() {
    return Promise.resolve();
  }
  stop() {
    return Promise.resolve();
  }
  touch() {}
  isRunning() {
    return false;
  }
  state() {
    return { running: false, cameras: [] };
  }
}

function makeController({ raw = baseRaw('/tmp/btnvis'), door = fakeDoor(), gate = fakeGate(), log = silentLog } = {}) {
  const cfg = norm(raw);
  const bus = createBus();
  const actions = [];
  bus.on('action', (e) => actions.push(e));
  const ctrl = new Controller({ cfg, bus, log, pipeline: new FakePipeline(), door, gate, displays: [], ringSources: [], timing: { minIntervalMs: 0 } });
  return { cfg, bus, ctrl, door, gate, actions };
}

test('controller: enabled (default) – state has enabled/available true, commands run as before', async () => {
  const { ctrl, door, gate, actions } = makeController();
  const s = ctrl.state();
  assert.equal(s.door.enabled, true);
  assert.equal(s.door.available, true);
  assert.equal(s.gate.enabled, true);
  assert.equal(s.gate.available, true);
  assert.equal(ctrl.available('door'), true);
  assert.equal(ctrl.available('gate'), true);
  assert.equal(ctrl.available('tv'), false);
  assert.equal((await ctrl.openDoor('t')).ok, true);
  assert.equal((await ctrl.gate('toggle', 't')).ok, true);
  assert.equal(door.calls, 1);
  assert.deepEqual(gate.calls, ['toggle']);
  assert.equal(actions.length, 2);
});

test('controller: a switched-off door/gate is refused with DISABLED and the integration is never called', async () => {
  const log = memoryLogger('info');
  const { ctrl, door, gate, actions } = makeController({ raw: baseRaw('/tmp/btnvis', { door: { enabled: false }, gate: { enabled: false } }), log });
  assert.deepEqual(await ctrl.openDoor('api:samsung-tv@127.0.0.1'), DISABLED);
  for (const cmd of ['toggle', 'open', 'close']) assert.deepEqual(await ctrl.gate(cmd, 'api:x'), DISABLED, cmd);
  assert.deepEqual(await ctrl.gate('explode', 'x'), { ok: false, error: 'bad-command', code: 'BAD_COMMAND' }, 'an unknown command is still BAD_COMMAND');
  assert.equal(door.calls, 0, 'the wicket is never opened');
  assert.deepEqual(gate.calls, [], 'the gate is never moved');
  assert.equal(actions.length, 0, 'no action event for a refused command');
  const s = ctrl.state();
  // every existing field keeps its meaning: the type is the configured one (the integration runs)
  assert.equal(s.door.type, 'hikvision');
  assert.equal(s.door.enabled, false);
  assert.equal(s.door.available, false);
  assert.equal(s.door.busy, false);
  assert.equal(s.door.lastResult, null);
  assert.equal(s.gate.type, 'homebridge-ui');
  assert.equal(s.gate.enabled, false);
  assert.equal(s.gate.available, false);
  assert.equal(s.gate.lastResult, null);
  assert.deepEqual(s.gate.commands, ['toggle', 'open', 'close']);
  assert.equal(s.gate.accessory, 'Brama');
  assert.equal(ctrl.available('door'), false);
  assert.equal(ctrl.available('gate'), false);
  // gate state polling goes on (harmless, read-only)
  ctrl.poke();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(gate.stateCalls, 1);
  assert.equal(ctrl.state().gate.state, 'closed');
  assert.deepEqual(gate.calls, []);
  assert.ok(log.lines.some((l) => /door open ODRZUCONE: wyłączone w konfiguracji \(door\.enabled = false, api:samsung-tv@127\.0\.0\.1\)/.test(l)), log.lines.join('\n'));
  assert.ok(log.lines.some((l) => /gate close ODRZUCONE: wyłączone w konfiguracji \(gate\.enabled = false, api:x\)/.test(l)));
});

test('controller: only one of them off; type none; type set but the integration was not built', async () => {
  const a = makeController({ raw: baseRaw('/tmp/btnvis', { gate: { enabled: false } }) });
  assert.deepEqual([a.ctrl.state().door.available, a.ctrl.state().gate.available], [true, false]);
  assert.equal((await a.ctrl.openDoor('t')).ok, true);
  assert.equal((await a.ctrl.gate('open', 't')).code, 'DISABLED');
  // type none: enabled is the flag (true when absent), available false, NOT_CONFIGURED as before
  const b = makeController({ raw: baseRaw('/tmp/btnvis', { door: { type: 'none' }, gate: { type: 'none', enabled: false } }), door: null, gate: null });
  const sb = b.ctrl.state();
  assert.deepEqual([sb.door.type, sb.door.enabled, sb.door.available], ['none', true, false]);
  assert.deepEqual([sb.gate.type, sb.gate.enabled, sb.gate.available], ['none', false, false]);
  assert.equal((await b.ctrl.openDoor('t')).code, 'NOT_CONFIGURED');
  assert.equal((await b.ctrl.gate('toggle', 't')).code, 'NOT_CONFIGURED');
  // configured, but the integration could not be created (safeCreate gave null)
  const c = makeController({ door: null, gate: null });
  const sc = c.ctrl.state();
  assert.deepEqual([sc.door.type, sc.door.enabled, sc.door.available], ['none', true, false]);
  assert.deepEqual([sc.gate.type, sc.gate.enabled, sc.gate.available], ['none', true, false]);
});

// ------------------------------------------------------------------------------------ HTTP

function request(port, method, p, { token = TOKEN, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { ...(token ? { 'X-Domofon-Token': token } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) };
    const req = http.request({ host: '127.0.0.1', port, method, path: p, agent: false, headers }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => {
        let json;
        try {
          json = JSON.parse(t);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, text: t, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

/** The first SSE `state` event of /api/events. */
function firstSseState(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: `/api/events?token=${VIEW}`, agent: false }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        const m = /event: state\ndata: (.*)\n\n/.exec(buf);
        if (m) {
          req.destroy();
          resolve(JSON.parse(m[1]));
        }
      });
      res.on('error', () => {});
    });
    req.on('error', reject);
  });
}

async function startServer(o = {}) {
  const t = makeController(o);
  const server = createHttpServer({ cfg: t.cfg, controller: t.ctrl, pipeline: new FakePipeline(), bus: t.bus, timing: { sseThrottleMs: 20 } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    ...t,
    port: server.address().port,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await t.ctrl.stop();
    },
  };
}

test('HTTP: switched off -> 404 {ok:false, error:"disabled", code:"DISABLED"} for every command, nothing sent; /api/state, /api/config and SSE carry enabled/available', async () => {
  const s = await startServer({ raw: baseRaw('/tmp/btnvis', { door: { enabled: false }, gate: { enabled: false } }) });
  try {
    const d = await request(s.port, 'POST', '/api/door/open');
    assert.equal(d.status, 404);
    assert.deepEqual(d.json, DISABLED);
    for (const cmd of ['toggle', 'open', 'close']) {
      const g = await request(s.port, 'POST', `/api/gate/${cmd}`, { body: { confirm: true } });
      assert.equal(g.status, 404, cmd);
      assert.deepEqual(g.json, DISABLED, cmd);
    }
    assert.equal(s.door.calls, 0);
    assert.deepEqual(s.gate.calls, []);
    const st = await request(s.port, 'GET', '/api/state', { token: VIEW });
    assert.equal(st.status, 200);
    assert.deepEqual([st.json.door.type, st.json.door.enabled, st.json.door.available], ['hikvision', false, false]);
    assert.deepEqual([st.json.gate.type, st.json.gate.enabled, st.json.gate.available], ['homebridge-ui', false, false]);
    const c = await request(s.port, 'GET', '/api/config', { token: VIEW });
    assert.deepEqual([c.json.door.enabled, c.json.door.available, c.json.gate.enabled, c.json.gate.available], [false, false, false, false]);
    const sse = await firstSseState(s.port);
    assert.deepEqual([sse.door.enabled, sse.door.available, sse.gate.enabled, sse.gate.available], [false, false, false, false]);
  } finally {
    await s.close();
  }
});

test('HTTP: on (default) -> 200 as before; type none stays 404 not-configured; /api/config.available false when the integration was not built', async () => {
  const on = await startServer();
  try {
    assert.equal((await request(on.port, 'POST', '/api/door/open')).status, 200);
    assert.equal((await request(on.port, 'POST', '/api/gate/toggle')).status, 200);
    const c = (await request(on.port, 'GET', '/api/config', { token: VIEW })).json;
    assert.deepEqual([c.door.enabled, c.door.available, c.gate.enabled, c.gate.available], [true, true, true, true]);
    const sse = await firstSseState(on.port);
    assert.deepEqual([sse.door.enabled, sse.door.available, sse.gate.enabled, sse.gate.available], [true, true, true, true]);
  } finally {
    await on.close();
  }
  const none = await startServer({ raw: baseRaw('/tmp/btnvis', { door: { type: 'none', enabled: false }, gate: { type: 'none' } }), door: null, gate: null });
  try {
    assert.deepEqual((await request(none.port, 'POST', '/api/door/open')).json, { ok: false, error: 'not-configured' });
    assert.deepEqual((await request(none.port, 'POST', '/api/gate/open')).json, { ok: false, error: 'not-configured' });
  } finally {
    await none.close();
  }
  // configured and switched on, but createDoor/createGate failed: the controller has no integration
  const lost = await startServer({ door: null, gate: null });
  try {
    const c = (await request(lost.port, 'GET', '/api/config', { token: VIEW })).json;
    assert.deepEqual([c.door.type, c.door.enabled, c.door.available], ['hikvision', true, false]);
    assert.deepEqual([c.gate.enabled, c.gate.available], [true, false]);
    const st = (await request(lost.port, 'GET', '/api/state', { token: VIEW })).json;
    assert.deepEqual([st.door.available, st.gate.available], [false, false], 'the same value as /api/config');
    const d = await request(lost.port, 'POST', '/api/door/open');
    assert.equal(d.status, 404);
    assert.equal(d.json.code, 'NOT_CONFIGURED');
  } finally {
    await lost.close();
  }
});

// ------------------------------------------------------------------------------------ admin config API

function tmpConfig(raw) {
  const dir = tmp();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(raw(dir), null, 2), { mode: 0o600 });
  const cfg = normalizeConfig(readConfigFile(file).raw, { dir });
  return { dir, file, cfg, ca: new ConfigAdmin({ file, dir, cfg }) };
}
const onDisk = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('admin config: door.enabled / gate.enabled are patchable leaves; GET shows the effective value', async () => {
  assert.equal(PATCHABLE.door.enabled, true);
  assert.equal(PATCHABLE.gate.enabled, true);
  checkPatch({ door: { enabled: false }, gate: { enabled: true } });
  checkPatch({ door: { enabled: null }, gate: { enabled: { $keep: true } } });
  const fk = (p) => {
    try {
      checkPatch(p);
      return null;
    } catch (err) {
      assert.ok(err instanceof PatchError);
      return err.body;
    }
  };
  assert.deepEqual(fk({ door: { enabledX: false } }), { error: 'forbidden-key', key: 'door.enabledX' });
  assert.equal(fk({ gate: { enabled: { on: false } } }).error, 'bad-patch');

  const { ca, file, cfg } = tmpConfig((dir) => baseRaw(dir));
  const g0 = ca.read().body;
  assert.equal(g0.config.door.enabled, true, 'absent = true in GET');
  assert.equal(g0.config.gate.enabled, true);
  assert.equal(g0.revision, configRevision(cfg));
  assert.equal(maskConfig(cfg).door.enabled, true);
  assert.equal('enabled' in cfg.door, false, 'maskConfig does not change the config it is given');
  // writing the default to a config without the key is no change: no write, no restart
  const same = await ca.apply({ patch: { door: { enabled: true }, gate: { enabled: true } }, source: 'portal', baseRevision: g0.revision });
  assert.deepEqual(same, { status: 200, body: { ok: true, revision: g0.revision, unchanged: true } });
  assert.equal('enabled' in onDisk(file).door, false);
  // off: a door change like any other (written, restart)
  const dry = await ca.apply({ patch: { door: { enabled: false } }, dryRun: true });
  assert.deepEqual(dry.body, { ok: true, revision: dry.body.revision, changed: true, sections: ['door'] });
  const off = await ca.apply({ patch: { door: { enabled: false } }, source: 'portal', baseRevision: g0.revision });
  assert.equal(off.status, 200);
  assert.equal(off.restart, true);
  assert.deepEqual(off.body.sections, ['door']);
  assert.equal(off.body.revision, dry.body.revision);
  assert.equal(onDisk(file).door.enabled, false);
  assert.equal(onDisk(file).door.type, 'hikvision', 'the door settings stay');
  const g1 = ca.read().body;
  assert.equal(g1.config.door.enabled, false);
  assert.equal(g1.config.gate.enabled, true);
  assert.equal(g1.restartPending, true);
  const gOff = await ca.apply({ patch: { gate: { enabled: false } }, source: 'portal' });
  assert.deepEqual(gOff.body.sections, ['gate']);
  assert.equal(ca.read().body.config.gate.enabled, false);
  assert.equal(ca.read().body.config.gate.homebridgeUi.password, null, 'secrets stay masked');
  // back on with true (or null = default): the revision of the original config again
  const back = await ca.apply({ patch: { door: { enabled: true }, gate: { enabled: null } }, source: 'portal' });
  assert.equal(back.status, 200);
  assert.deepEqual(back.body.sections, ['door', 'gate']);
  assert.equal(back.body.revision, g0.revision);
  assert.equal(onDisk(file).door.enabled, true);
  assert.equal('enabled' in onDisk(file).gate, false);
  // wrong type: 422 with the Polish problem, nothing written
  const before = fs.readFileSync(file, 'utf8');
  const bad = await ca.apply({ patch: { door: { enabled: 'nie' } } });
  assert.equal(bad.status, 422);
  assert.deepEqual(bad.body, { error: 'invalid-config', problems: ['door.enabled: oczekiwano true lub false'] });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

// ------------------------------------------------------------------------------------ CLI and startApp

function capture() {
  let text = '';
  const w = new Writable({
    write(chunk, enc, cb) {
      text += chunk;
      cb();
    },
  });
  return {
    w,
    get text() {
      return text;
    },
  };
}

async function runCli(args) {
  const out = capture();
  const err = capture();
  const code = await cliMain(args, { stdout: out.w, stderr: err.w, env: { ...process.env, DOMOFON_CONFIG: '' } });
  return { code, out: out.text, err: err.text, all: out.text + err.text };
}

function writeConfig(raw) {
  const dir = tmp();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(raw(dir), null, 2), { mode: 0o600 });
  return file;
}

test('CLI validate: a config without the new keys passes as before; switched-off devices are named', T, async () => {
  const plain = await runCli(['validate', '--config', writeConfig((dir) => baseRaw(dir))]);
  assert.equal(plain.code, 0, plain.all);
  assert.match(plain.out, /Konfiguracja poprawna/);
  assert.match(plain.out, /Furtka: +hikvision \(drzwi nr 1\)\n/);
  assert.match(plain.out, /Brama: +homebridge-ui \(akcesorium „Brama”, tryb toggle\)\n/);
  assert.ok(!/wyłączona/.test(plain.out));
  const off = await runCli(['validate', '--config', writeConfig((dir) => baseRaw(dir, { door: { enabled: false }, gate: { enabled: false } }))]);
  assert.equal(off.code, 0, off.all);
  assert.match(off.out, /Furtka: +hikvision \(drzwi nr 1\) – wyłączona – przycisk ukryty na telewizorach, polecenia odrzucane \(door\.enabled = false\)/);
  assert.match(off.out, /Brama: +homebridge-ui \(akcesorium „Brama”, tryb toggle\) – wyłączona – przycisk ukryty na telewizorach, polecenia odrzucane \(gate\.enabled = false\)/);
  const bad = await runCli(['validate', '--config', writeConfig((dir) => baseRaw(dir, { gate: { enabled: 'tak' } }))]);
  assert.equal(bad.code, 2);
  assert.match(bad.all, /gate\.enabled: oczekiwano true lub false/);
  for (const r of [plain, off, bad]) assert.ok(!r.all.includes(HIK_PW) && !r.all.includes(HB_PW) && !r.all.includes(TOKEN));
});

test('CLI check: a switched-off gate and door are not checked (info lines, no failure)', T, async () => {
  const file = writeConfig((dir) => baseRaw(dir, { hikvision: { host: null }, door: { type: 'http', enabled: false, http: { url: 'http://127.0.0.1:1/door' } }, gate: { enabled: false } }));
  const r = await runCli(['check', '--config', file]);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /\nBrama:\n {2}– wyłączona – przycisk ukryty na telewizorach, polecenia odrzucane \(gate\.enabled = false\) – połączenie \(homebridge-ui\) nie jest sprawdzane\n/);
  assert.ok(!/Homebridge config-ui-x http:\/\/127\.0\.0\.1:1/.test(r.out), 'config-ui-x is not contacted');
  assert.ok(!r.all.includes(HB_PW));
});

test('hub (startApp): switched-off door and gate – integrations built, commands 404 DISABLED, state, `status` shows „wyłączona”', T, async () => {
  const file = writeConfig((dir) =>
    baseRaw(dir, {
      door: { enabled: false },
      // an http gate needs no state requests (getState is 'unknown' without a call)
      gate: { type: 'http', enabled: false, http: { toggle: { url: 'http://127.0.0.1:1/toggle' } } },
    }),
  );
  const log = memoryLogger('info');
  const app = await startApp({ configPath: file, log });
  try {
    assert.ok(log.lines.some((l) => /Furtka wyłączona w konfiguracji \(door\.enabled = false\) – przycisk ukryty na telewizorach, polecenia odrzucane/.test(l)), log.lines.join('\n'));
    assert.ok(log.lines.some((l) => /Brama wyłączona w konfiguracji \(gate\.enabled = false\)/.test(l)));
    const st = (await request(app.port, 'GET', '/api/state', { token: VIEW })).json;
    assert.deepEqual([st.door.type, st.door.enabled, st.door.available], ['hikvision', false, false]);
    assert.deepEqual([st.gate.type, st.gate.enabled, st.gate.available], ['http', false, false]);
    const d = await request(app.port, 'POST', '/api/door/open');
    assert.deepEqual([d.status, d.json], [404, DISABLED]);
    const g = await request(app.port, 'POST', '/api/gate/toggle');
    assert.deepEqual([g.status, g.json], [404, DISABLED]);
    const viewer = await request(app.port, 'POST', '/api/door/open', { token: VIEW });
    assert.equal(viewer.status, 403, 'the scope check still comes first');
    const s = await runCli(['status', '--config', file, '--hub', `http://127.0.0.1:${app.port}`]);
    assert.equal(s.code, 0, s.all);
    assert.match(s.out, /\nFurtka: wyłączona – przycisk ukryty na telewizorach, polecenia odrzucane \(typ hikvision\), ostatnio: brak\n/);
    assert.match(s.out, /\nBrama: wyłączona – przycisk ukryty na telewizorach, polecenia odrzucane \(typ http\), stan: nieznany, ostatnio: brak\n/);
    assert.ok(!/^(Furtka|Brama):.*nie skonfigurowano/m.test(s.out));
    assert.ok(!s.all.includes(TOKEN) && !s.all.includes(HIK_PW));
  } finally {
    await app.stop();
  }
});

test('hub (startApp): without the keys the buttons are available as before', T, async () => {
  const app = await startApp({ configPath: writeConfig((dir) => baseRaw(dir, { gate: { type: 'none' } })), log: silentLog });
  try {
    const st = (await request(app.port, 'GET', '/api/state', { token: VIEW })).json;
    assert.deepEqual([st.door.type, st.door.enabled, st.door.available], ['hikvision', true, true]);
    assert.deepEqual([st.gate.type, st.gate.enabled, st.gate.available], ['none', true, false]);
    const c = (await request(app.port, 'GET', '/api/config', { token: VIEW })).json;
    assert.deepEqual([c.door.enabled, c.door.available, c.gate.enabled, c.gate.available], [true, true, false, false]);
  } finally {
    await app.stop();
  }
});
