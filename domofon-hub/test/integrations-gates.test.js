// Gates: shared mode logic, homebridge-config-ui-x gate, HAP insecure gate and HTTP gate/door.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  HomebridgeUiGate,
  decideToggle,
  hkShort,
  hkTypeIs,
  doorStateName,
  NO_ACCESSORIES_HINT,
  HB_LOGIN_FAILED_MSG,
  HB_LOGIN_THROTTLED_MSG,
  SWITCH_ONLY_TOGGLE_MSG,
} from '../src/integrations/gate-homebridge-ui.js';
import { HapInsecureGate, HAP_AUTH_HINT } from '../src/integrations/gate-hap.js';
import { runHttpAction, HttpGate, HttpDoor, statusMatches } from '../src/integrations/http-action.js';
import { startMockHomebridgeUi, makeGarageService, makeSwitchService, makeOtherService } from './mocks/homebridge-ui.js';
import { startMockHap, makeHapBridge, makeHapGarage, makeHapSwitch } from './mocks/hap.js';
import { listen, closeServer, trackSockets, readBody, sleep, freePort } from './mocks/util.js';

const T = { timeout: 10000 };

describe('shared HomeKit helpers and toggle logic', () => {
  test('hkShort/hkTypeIs accept short, full UUID (any case) and config-ui-x names', T, () => {
    assert.equal(hkShort('41'), '41');
    assert.equal(hkShort('00000041-0000-1000-8000-0026BB765291'), '41');
    assert.equal(hkShort('00000041-0000-1000-8000-0026bb765291'), '41');
    assert.equal(hkShort('0000000E-0000-1000-8000-0026BB765291'), 'E');
    assert.equal(hkShort('e'), 'E');
    assert.equal(hkShort('GarageDoorOpener'), '41');
    assert.equal(hkShort('Garage Door Opener'), '41');
    assert.equal(hkShort('TargetDoorState'), '32');
    assert.equal(hkShort('xyz-not-a-type'), null);
    assert.ok(hkTypeIs('00000049-0000-1000-8000-0026BB765291', '49'));
    assert.ok(hkTypeIs('Switch', '49'));
    assert.ok(!hkTypeIs('41', '49'));
    assert.ok(!hkTypeIs(undefined, '49'));
  });

  test('doorStateName maps CurrentDoorState', T, () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, null, undefined, 'x'].map(doorStateName), [
      'open', 'closed', 'opening', 'closing', 'stopped', 'unknown', 'unknown', 'unknown', 'unknown',
    ]);
  });

  test('decideToggle follows DESIGN §5.4', T, () => {
    assert.equal(decideToggle('closed', null), 'open');
    assert.equal(decideToggle('closing', 'close'), 'open');
    assert.equal(decideToggle('open', null), 'close');
    assert.equal(decideToggle('opening', 'open'), 'close');
    assert.equal(decideToggle('stopped', 'close'), 'close');
    assert.equal(decideToggle('unknown', null), 'open');
    assert.equal(decideToggle('unknown', 'open'), 'close');
    assert.equal(decideToggle('unknown', 'close'), 'open');
  });
});

describe('HomebridgeUiGate (config-ui-x)', () => {
  let ui;
  const GATE = 'gate-unique-0001';
  const SW = 'switch-unique-0002';
  const make = (extra = {}) =>
    new HomebridgeUiGate({ url: ui.url, username: 'admin', password: 'hb-secret', accessory: 'brama', mode: 'toggle', ...extra });

  before(async () => {
    ui = await startMockHomebridgeUi({
      username: 'admin',
      password: 'hb-secret',
      accessories: [
        makeOtherService({ uniqueId: 'lamp-1', name: 'Lampa' }),
        makeSwitchService({ uniqueId: SW, name: 'Brama' }), // same name: the garage opener must win
        makeGarageService({ uniqueId: GATE, name: 'Brama', current: 1, target: 1 }),
        makeSwitchService({ uniqueId: 'cycle-3', name: 'Brama cykl' }),
      ],
    });
  });
  after(async () => {
    await ui.close();
  });
  beforeEach(() => {
    ui.puts.length = 0;
    ui.setPassword('hb-secret');
    ui.setInsecure(true);
    ui.setAccessoriesError(false);
  });

  test('logs in, finds the GarageDoorOpener by name (case-insensitive) and PUTs TargetDoorState', T, async () => {
    const gate = make({ accessory: 'BRAMA' });
    assert.deepEqual(gate.state(), { type: 'homebridge-ui', accessory: 'BRAMA', resolved: false, kind: null, error: null });
    const r = await gate.open();
    assert.deepEqual(r, { ok: true, action: 'open', sent: { characteristicType: 'TargetDoorState', value: 0 } });
    assert.deepEqual(ui.puts, [{ uniqueId: GATE, body: { characteristicType: 'TargetDoorState', value: 0 } }]);
    assert.equal(ui.logins.filter((l) => l.ok).length >= 1, true);
    const st = gate.state();
    assert.equal(st.resolved, true);
    assert.equal(st.error, null);
    assert.equal(await gate.getState(), 'open');
    await gate.close();
    assert.deepEqual(ui.puts[1].body, { characteristicType: 'TargetDoorState', value: 1 });
    assert.equal(await gate.getState(), 'closed');
  });

  test('matches uniqueId first, then serviceName, then accessoryInformation.Name', T, async () => {
    const byId = make({ accessory: SW.toUpperCase() });
    await byId.toggle();
    assert.deepEqual(ui.puts.pop(), { uniqueId: SW, body: { characteristicType: 'On', value: true } });
    assert.equal(byId.state().kind, 'switch');
    ui.setAccessories([
      makeGarageService({ uniqueId: 'g-acc', name: 'Napęd', accessoryName: 'Brama wjazdowa' }),
    ]);
    try {
      const byAcc = make({ accessory: 'brama wjazdowa' });
      await byAcc.close();
      assert.deepEqual(ui.puts.pop(), { uniqueId: 'g-acc', body: { characteristicType: 'TargetDoorState', value: 1 } });
    } finally {
      ui.setAccessories([
        makeOtherService({ uniqueId: 'lamp-1', name: 'Lampa' }),
        makeSwitchService({ uniqueId: SW, name: 'Brama' }),
        makeGarageService({ uniqueId: GATE, name: 'Brama', current: 1, target: 1 }),
        makeSwitchService({ uniqueId: 'cycle-3', name: 'Brama cykl' }),
      ]);
    }
  });

  test('toggle semantics per CurrentDoorState', T, async () => {
    const gate = make();
    const cases = [
      [1, 0], // closed -> open
      [3, 0], // closing -> open
      [0, 1], // open -> close
      [2, 1], // opening -> close
      [4, 1], // stopped -> close
    ];
    for (const [current, expected] of cases) {
      ui.setValue(GATE, 'CurrentDoorState', current);
      const r = await gate.toggle();
      assert.equal(r.ok, true);
      assert.equal(r.previous, doorStateName(current));
      assert.deepEqual(ui.puts.pop().body, { characteristicType: 'TargetDoorState', value: expected }, `current=${current}`);
    }
  });

  test('toggle with unknown state alternates, starting with open', T, async () => {
    const gate = make();
    // a CurrentDoorState the gate cannot map -> 'unknown'
    ui.setValue(GATE, 'CurrentDoorState', 9);
    const orig = ui.service(GATE);
    assert.ok(orig);
    const values = [];
    for (let i = 0; i < 3; i++) {
      ui.setValue(GATE, 'CurrentDoorState', 9); // keep it unknown after every PUT
      const r = await gate.toggle();
      assert.equal(r.previous, 'unknown');
      values.push(ui.puts.pop().body.value);
    }
    assert.deepEqual(values, [0, 1, 0]);
    ui.setValue(GATE, 'CurrentDoorState', 1);
  });

  test('garage mode only accepts a GarageDoorOpener; switch mode: toggle cycles, open/close are refused', T, async () => {
    const garage = make({ mode: 'garage', accessory: 'Brama cykl' });
    await assert.rejects(garage.open(), (err) => err.code === 'NOT_FOUND');

    const sw = make({ mode: 'switch', accessory: 'Brama' });
    for (const cmd of ['open', 'close']) {
      // a cycle cannot know the direction: "close" could open a closed gate, so nothing is sent
      await assert.rejects(sw[cmd](), (err) => err.code === 'NOT_SUPPORTED' && err.message === SWITCH_ONLY_TOGGLE_MSG, cmd);
      assert.equal(ui.puts.length, 0, cmd);
    }
    const r = await sw.toggle();
    assert.equal(r.action, 'cycle');
    assert.deepEqual(ui.puts.pop(), { uniqueId: SW, body: { characteristicType: 'On', value: true } });
    const n = ui.requests.length;
    assert.equal(await sw.getState(), 'unknown');
    assert.equal(ui.requests.length, n, 'switch mode state needs no request');

    const auto = make({ accessory: 'brama cykl' }); // toggle mode + only a Switch matches
    await assert.rejects(auto.close(), (err) => err.code === 'NOT_SUPPORTED');
    await assert.rejects(auto.open(), (err) => err.code === 'NOT_SUPPORTED');
    assert.equal(ui.puts.length, 0, 'the fallback Switch is never cycled by open/close');
    await auto.toggle();
    assert.deepEqual(ui.puts.pop(), { uniqueId: 'cycle-3', body: { characteristicType: 'On', value: true } });
    assert.equal(auto.state().kind, 'switch');
    assert.equal(await auto.getState(), 'unknown');
  });

  test('wrong password: the state refresh never logs in again during the back-off (login lockout protection)', T, async () => {
    const bad = make({ password: 'wrong', loginBackoffMs: [400, 800] });
    const n0 = ui.logins.length;
    assert.equal(await bad.getState(), 'unknown');
    assert.equal(ui.logins.length, n0 + 1, 'one failed login');
    const r0 = ui.requests.length;
    for (let i = 0; i < 20; i++) assert.equal(await bad.getState(), 'unknown');
    assert.equal(ui.logins.length, n0 + 1, 'no further login from 20 state refreshes');
    assert.equal(ui.requests.length, r0, 'no request at all');
    assert.equal(bad.state().error, HB_LOGIN_FAILED_MSG);
    assert.ok(bad.loginBlockedForMs() > 0);
    // an explicit command (a user pressing the button) may still try once
    await assert.rejects(bad.toggle(), (err) => err.code === 'AUTH');
    assert.equal(ui.logins.length, n0 + 2);
    assert.equal(ui.puts.length, 0);
    // after the back-off the refresh tries once more (the second step is longer)
    await sleep(850);
    assert.equal(await bad.getState(), 'unknown');
    assert.equal(ui.logins.length, n0 + 3);
    assert.equal(await bad.getState(), 'unknown');
    assert.equal(ui.logins.length, n0 + 3);
    // fixed password: the next explicit command logs in and clears the block
    ui.setPassword('wrong');
    try {
      await bad.open();
      assert.equal(bad.state().error, null);
      assert.equal(bad.loginBlockedForMs(), 0);
      assert.equal(ui.puts.length, 1);
    } finally {
      ui.setPassword('hb-secret');
    }
  });

  test('a throttled login (HTTP 429) blocks automatic logins the same way', T, async () => {
    ui.setLoginStatus(429);
    try {
      const gate = make();
      const n0 = ui.logins.length;
      assert.equal(await gate.getState(), 'unknown');
      for (let i = 0; i < 10; i++) await gate.getState();
      assert.equal(ui.logins.length, n0 + 1);
      assert.equal(gate.state().error, HB_LOGIN_THROTTLED_MSG);
    } finally {
      ui.setLoginStatus(null);
    }
  });

  test('re-login once after a 401, then succeed', T, async () => {
    const gate = make();
    await gate.getState();
    const loginsBefore = ui.logins.length;
    ui.expireTokens();
    await gate.open();
    assert.equal(ui.logins.length, loginsBefore + 1, 'exactly one new login');
    assert.equal(ui.puts.length, 1);
  });

  test('401 that persists after re-login -> AUTH; wrong password -> AUTH', T, async () => {
    const gate = make();
    await gate.getState();
    ui.expireTokens();
    ui.setPassword('changed');
    await assert.rejects(gate.open(), (err) => err.code === 'AUTH');
    assert.match(gate.state().error, /Homebridge/);
    assert.equal(ui.puts.length, 0);

    const bad = make({ password: 'wrong' });
    const n = ui.logins.length;
    await assert.rejects(bad.toggle(), (err) => err.code === 'AUTH');
    assert.equal(ui.logins.length, n + 1, 'a rejected login is not retried');
    assert.equal(await bad.getState(), 'unknown', 'getState never throws');
  });

  test('one login at a time (mutex) for concurrent calls', T, async () => {
    const gate = make();
    const n = ui.logins.length;
    await Promise.all([gate.getState(), gate.getState(), gate.describe(), gate.getState()]);
    assert.equal(ui.logins.length, n + 1);
  });

  test('NOT_FOUND lists the accessory names found', T, async () => {
    const gate = make({ accessory: 'Furtka ogrodowa' });
    await assert.rejects(gate.open(), (err) => {
      assert.equal(err.code, 'NOT_FOUND');
      assert.deepEqual(err.names, ['Lampa', 'Brama', 'Brama cykl']);
      assert.match(err.message, /Furtka ogrodowa/);
      assert.match(err.message, /Lampa, Brama, Brama cykl/);
      return true;
    });
    assert.equal(gate.state().resolved, false);
    assert.match(gate.state().error, /Nie znaleziono/);
  });

  test('NO_ACCESSORIES with the insecure-mode hint (empty list and error)', T, async () => {
    ui.setInsecure(false);
    await assert.rejects(make().open(), (err) => {
      assert.equal(err.code, 'NO_ACCESSORIES');
      assert.ok(err.message.includes(NO_ACCESSORIES_HINT));
      assert.ok(err.message.includes('Włącz w Homebridge tryb insecure (sterowanie akcesoriami)'));
      return true;
    });
    ui.setInsecure(true);
    ui.setAccessoriesError(true);
    await assert.rejects(make().open(), (err) => err.code === 'NO_ACCESSORIES' && /HTTP 500/.test(err.message));
  });

  test('describe() and listAccessories() for the CLI', T, async () => {
    const gate = make();
    ui.setValue(GATE, 'CurrentDoorState', 1);
    ui.setValue(SW, 'On', false);
    assert.deepEqual(await gate.describe(), ['Lampa', 'Brama', 'Brama cykl']);
    const list = await gate.listAccessories();
    const g = list.find((x) => x.uniqueId === GATE);
    assert.equal(g.state, 'closed');
    assert.equal(list.find((x) => x.uniqueId === SW).state, 'off');
  });

  test('bad config does not throw from the constructor', T, async () => {
    const gate = new HomebridgeUiGate({ url: '', accessory: 'x' });
    assert.match(gate.state().error, /Homebridge/);
    await assert.rejects(gate.open(), (err) => err.code === 'CONFIG');
    assert.equal(await gate.getState(), 'unknown');
    const badMode = new HomebridgeUiGate({ url: ui.url, accessory: 'x', mode: 'weird' });
    await assert.rejects(badMode.toggle(), (err) => err.code === 'CONFIG');
  });

  test('unreachable Homebridge -> NET', T, async () => {
    const port = await freePort();
    const gate = new HomebridgeUiGate({ url: `http://127.0.0.1:${port}`, username: 'a', password: 'b', accessory: 'Brama' });
    await assert.rejects(gate.open(), (err) => err.code === 'NET');
  });
});

describe('HapInsecureGate', () => {
  let hap;
  const PIN = '031-45-154';
  const make = (extra = {}) => new HapInsecureGate({ host: '127.0.0.1', port: hap.port, pin: PIN, accessory: 'Brama', mode: 'toggle', ...extra });

  before(async () => {
    hap = await startMockHap({
      pin: PIN,
      accessories: [
        makeHapBridge('Mostek 0001'),
        makeHapSwitch({ aid: 3, name: 'Światło' }),
        makeHapGarage({ aid: 7, name: 'Brama', current: 1, target: 1 }),
        makeHapGarage({ aid: 9, name: 'Garaż', fullUuids: true, serviceName: null }),
      ],
    });
  });
  after(async () => {
    await hap.close();
  });
  beforeEach(() => {
    hap.writes.length = 0;
    hap.setInsecure(true);
    hap.failWritesWith(null);
  });

  test('finds aid/iid by the Name characteristic and PUTs TargetDoorState with the PIN header', T, async () => {
    const gate = make();
    const r = await gate.open();
    assert.deepEqual(r, { ok: true, action: 'open', sent: { aid: 7, iid: 10, value: 0 } });
    assert.deepEqual(hap.writes, [{ aid: 7, iid: 10, value: 0 }]);
    const put = hap.requests.find((q) => q.method === 'PUT');
    assert.equal(put.url, '/characteristics');
    assert.equal(put.authorization, PIN);
    assert.deepEqual(put.body, { characteristics: [{ aid: 7, iid: 10, value: 0 }] });
    assert.ok(hap.requests.every((q) => q.authorization === PIN));
    assert.equal(gate.state().resolved, true);
    assert.equal(await gate.getState(), 'open');
    assert.ok(hap.requests.some((q) => q.url === '/characteristics?id=7.9'));
  });

  test('accessory-level name (full UUID types, no service Name) selects its GarageDoorOpener', T, async () => {
    const gate = make({ accessory: 'garaż' });
    await gate.close();
    assert.deepEqual(hap.writes, [{ aid: 9, iid: 10, value: 1 }]);
    assert.equal(await gate.getState(), 'closed');
  });

  test('toggle reads CurrentDoorState first', T, async () => {
    const gate = make();
    hap.setValue(7, 9, 1);
    let r = await gate.toggle();
    assert.equal(r.previous, 'closed');
    assert.deepEqual(hap.writes.pop(), { aid: 7, iid: 10, value: 0 });
    hap.setValue(7, 9, 2);
    r = await gate.toggle();
    assert.equal(r.previous, 'opening');
    assert.deepEqual(hap.writes.pop(), { aid: 7, iid: 10, value: 1 });
  });

  test('switch accessory: toggle writes On=true; open/close are refused and write nothing', T, async () => {
    const gate = make({ accessory: 'światło', mode: 'switch' });
    for (const cmd of ['open', 'close']) {
      await assert.rejects(gate[cmd](), (err) => err.code === 'NOT_SUPPORTED', cmd);
      assert.equal(hap.writes.length, 0, cmd);
    }
    const r = await gate.toggle();
    assert.equal(r.action, 'cycle');
    assert.deepEqual(hap.writes.pop(), { aid: 3, iid: 9, value: true });
    assert.equal(gate.state().kind, 'switch');
    assert.equal(await gate.getState(), 'unknown');
    const auto = make({ accessory: 'światło' }); // toggle mode falls back to the Switch
    await assert.rejects(auto.close(), (err) => err.code === 'NOT_SUPPORTED');
    assert.equal(hap.writes.length, 0);
  });

  test('470 -> AUTH with the Polish hint; wrong PIN too', T, async () => {
    hap.setInsecure(false);
    await assert.rejects(make().open(), (err) => {
      assert.equal(err.code, 'AUTH');
      assert.ok(err.message.includes(HAP_AUTH_HINT));
      assert.ok(err.message.includes('zły PIN albo Homebridge bez trybu insecure'));
      return true;
    });
    hap.setInsecure(true);
    await assert.rejects(make({ pin: '111-11-111' }).open(), (err) => err.code === 'AUTH');
  });

  test('207 with an error status -> DEVICE; NOT_FOUND lists names', T, async () => {
    hap.failWritesWith(-70402);
    await assert.rejects(make().open(), (err) => err.code === 'DEVICE' && err.hapStatus === -70402);
    hap.failWritesWith(null);
    await assert.rejects(make({ accessory: 'Nieznane' }).open(), (err) => {
      assert.equal(err.code, 'NOT_FOUND');
      assert.ok(err.names.includes('Brama'));
      assert.ok(err.names.includes('Mostek 0001'));
      return true;
    });
    assert.deepEqual((await make().describe()).slice(0, 2), ['Mostek 0001', 'Światło']);
  });

  test('missing port is CONFIG and sends nothing', T, async () => {
    const n = hap.requests.length;
    const gate = new HapInsecureGate({ host: '127.0.0.1', port: 0, pin: PIN, accessory: 'Brama' });
    assert.match(gate.state().error, /port/);
    await assert.rejects(gate.open(), (err) => err.code === 'CONFIG');
    assert.equal(await gate.getState(), 'unknown');
    assert.equal(hap.requests.length, n);
  });
});

describe('http-action', () => {
  let server;
  let sockets;
  let base;
  const seen = [];
  before(async () => {
    server = http.createServer(async (req, res) => {
      const body = (await readBody(req)).toString();
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url.startsWith('/slow')) await sleep(400);
      const status = Number(new URL(req.url, 'http://x').searchParams.get('status') || 200);
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(`resp ${req.url}`);
    });
    sockets = trackSockets(server);
    base = `http://127.0.0.1:${await listen(server)}`;
  });
  after(async () => {
    await closeServer(server, sockets);
  });

  test('statusMatches', T, () => {
    assert.ok(statusMatches(204));
    assert.ok(!statusMatches(302));
    assert.ok(statusMatches(302, [200, '3xx']));
    assert.ok(statusMatches(404, 404));
    assert.ok(statusMatches(201, '201'));
    assert.ok(!statusMatches(500, ['2xx', 404]));
  });

  test('runHttpAction sends method, headers, body and returns status and text', T, async () => {
    const r = await runHttpAction({ method: 'POST', url: `${base}/open`, headers: { 'X-Test': '1' }, body: 'abc' });
    assert.deepEqual(r, { status: 200, body: 'resp /open' });
    const req = seen[seen.length - 1];
    assert.equal(req.method, 'POST');
    assert.equal(req.headers['x-test'], '1');
    assert.equal(req.body, 'abc');
    await runHttpAction({ method: 'PUT', url: `${base}/json`, body: { a: 1 } });
    assert.equal(seen[seen.length - 1].headers['content-type'], 'application/json');
    assert.equal(seen[seen.length - 1].body, '{"a":1}');
    await runHttpAction({ url: `${base}/basic`, username: 'u', password: 'p' });
    assert.equal(seen[seen.length - 1].headers.authorization, 'Basic ' + Buffer.from('u:p').toString('base64'));
  });

  test('status outside expectStatus -> HTTP; timeout -> TIMEOUT; missing url -> CONFIG', T, async () => {
    await assert.rejects(runHttpAction({ url: `${base}/x?status=500` }), (err) => err.code === 'HTTP' && err.status === 500);
    const r = await runHttpAction({ url: `${base}/x?status=404`, expectStatus: [404] });
    assert.equal(r.status, 404);
    await assert.rejects(runHttpAction({ url: `${base}/slow`, timeoutMs: 100 }), (err) => err.code === 'TIMEOUT');
    await assert.rejects(runHttpAction({}), (err) => err.code === 'CONFIG');
  });

  test('HttpGate: toggle alternates open/close without a toggle action; uses toggle when given', T, async () => {
    const gate = new HttpGate({ open: { url: `${base}/g/open` }, close: { method: 'POST', url: `${base}/g/close` } });
    const urls = [];
    for (let i = 0; i < 3; i++) {
      const r = await gate.toggle();
      assert.equal(r.ok, true);
      urls.push(seen[seen.length - 1].url);
    }
    assert.deepEqual(urls, ['/g/open', '/g/close', '/g/open']);
    assert.equal(await gate.getState(), 'unknown');
    assert.deepEqual(gate.state(), { type: 'http', accessory: null, resolved: true, error: null });

    const withToggle = new HttpGate({ toggle: { url: `${base}/g/toggle` } });
    await withToggle.toggle();
    await withToggle.toggle();
    assert.deepEqual(seen.slice(-2).map((s) => s.url), ['/g/toggle', '/g/toggle']);
    await assert.rejects(withToggle.open(), (err) => err.code === 'CONFIG');
    assert.match(withToggle.state().error, /open/);
  });

  test('HttpDoor.open returns ok and ms; failures are recorded in state()', T, async () => {
    const door = new HttpDoor({ method: 'POST', url: `${base}/door` });
    const r = await door.open();
    assert.equal(r.ok, true);
    assert.equal(typeof r.ms, 'number');
    assert.deepEqual(door.state(), { type: 'http', error: null });
    const bad = new HttpDoor({ url: `${base}/door?status=503` });
    await assert.rejects(bad.open(), (err) => err.code === 'HTTP');
    assert.match(bad.state().error, /503/);
  });
});
