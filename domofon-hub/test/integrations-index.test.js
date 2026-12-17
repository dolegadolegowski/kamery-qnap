// Integration factories (src/integrations/index.js) with mock devices on 127.0.0.1.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  createDoor,
  createGate,
  createTv,
  createRingSources,
  createNotifier,
  resolveTokenFile,
  WebhookRingSource,
  HikvisionRingPoller,
  MqttRingSource,
  HomebridgeUiGate,
  HapInsecureGate,
  HttpGate,
  HttpDoor,
  SamsungTv,
} from '../src/integrations/index.js';
import { startMockHikvision } from './mocks/hikvision.js';
import { HIK_AUTH_LOCKED_MSG } from '../src/integrations/hikvision.js';
import { startMockHomebridgeUi, makeGarageService } from './mocks/homebridge-ui.js';
import { startMockTv } from './mocks/samsung-tv.js';
import { waitFor } from './mocks/util.js';

const T = { timeout: 10000 };

function baseCfg(over = {}) {
  return {
    hikvision: { host: '127.0.0.1', port: 1, https: false, username: 'u', password: 'p', timeoutMs: 1000 },
    door: { type: 'none', doorNo: 1, label: 'Otwórz furtkę', http: {} },
    gate: { type: 'none', label: 'Brama', mode: 'toggle', homebridgeUi: {}, hap: {}, http: {} },
    ring: { cooldownSec: 25, sources: [] },
    tv: { host: '', appId: 'DomofonApp.Domofon', launchOnRing: true, wsFallback: false, wsName: 'Domofon', tokenFile: null },
    notify: { onRing: [] },
    ...over,
  };
}

describe('integration factories', () => {
  test('none / empty config -> null', T, () => {
    const cfg = baseCfg();
    assert.equal(createDoor(cfg, {}), null);
    assert.equal(createGate(cfg, {}), null);
    assert.equal(createTv(cfg, {}), null);
    assert.deepEqual(createRingSources(cfg, {}), []);
    assert.equal(createDoor({}, {}), null);
    assert.equal(createGate({}, {}), null);
    assert.equal(createTv({}, {}), null);
    assert.deepEqual(createRingSources({}, {}), []);
  });

  test('createDoor(hikvision) opens door <doorNo> on the mock and returns {ok, ms}', T, async () => {
    const hik = await startMockHikvision({ username: 'u', password: 'p' });
    try {
      const cfg = baseCfg({
        hikvision: { host: '127.0.0.1', port: hik.port, username: 'u', password: 'p', timeoutMs: 1000 },
        door: { type: 'hikvision', doorNo: 2, label: 'Otwórz furtkę' },
      });
      const door = createDoor(cfg, {});
      assert.equal(door.type, 'hikvision');
      const r = await door.open();
      assert.equal(r.ok, true);
      assert.equal(typeof r.ms, 'number');
      assert.equal(r.statusString, 'OK');
      assert.deepEqual(hik.doorOpens.map((d) => d.doorNo), [2]);
      assert.deepEqual(door.state(), { type: 'hikvision', error: null });
      hik.setDoorResponse({ statusCode: 4, statusString: 'Invalid Operation', subStatusCode: 'notSupport' });
      await assert.rejects(door.open(), (err) => err.code === 'DEVICE');
      assert.match(door.state().error, /Invalid Operation/);
    } finally {
      await hik.close();
    }
  });

  test('createDoor(http) and createGate(http)', T, () => {
    const cfg = baseCfg({
      door: { type: 'http', http: { method: 'POST', url: 'http://127.0.0.1:1/door' } },
      gate: { type: 'http', mode: 'toggle', http: { open: { url: 'http://127.0.0.1:1/o' } } },
    });
    assert.ok(createDoor(cfg, {}) instanceof HttpDoor);
    assert.ok(createGate(cfg, {}) instanceof HttpGate);
  });

  test('createGate(homebridge-ui) passes mode and works against the mock', T, async () => {
    const ui = await startMockHomebridgeUi({ accessories: [makeGarageService({ uniqueId: 'g1', name: 'Brama', current: 1 })] });
    try {
      const cfg = baseCfg({
        gate: {
          type: 'homebridge-ui',
          mode: 'garage',
          homebridgeUi: { url: ui.url, username: 'admin', password: 'secret', otp: null, accessory: 'Brama' },
        },
      });
      const gate = createGate(cfg, {});
      assert.ok(gate instanceof HomebridgeUiGate);
      assert.equal(gate.mode, 'garage');
      await gate.toggle();
      assert.deepEqual(ui.puts, [{ uniqueId: 'g1', body: { characteristicType: 'TargetDoorState', value: 0 } }]);
    } finally {
      await ui.close();
    }
  });

  test('createGate(hap) builds a HapInsecureGate', T, () => {
    const cfg = baseCfg({ gate: { type: 'hap', mode: 'switch', hap: { host: '127.0.0.1', port: 1, pin: '031-45-154', accessory: 'Brama' } } });
    const g = createGate(cfg, {});
    assert.ok(g instanceof HapInsecureGate);
    assert.equal(g.mode, 'switch');
  });

  test('createTv uses the token file from the config, else <configDir>/state/tv-token.txt', T, async () => {
    const mock = await startMockTv();
    try {
      const cfg = baseCfg({ tv: { host: '127.0.0.1', appId: 'DomofonApp.Domofon', tokenFile: '/tmp/x/tv-token.txt' } });
      const tv = createTv(cfg, {});
      assert.ok(tv instanceof SamsungTv);
      assert.equal(tv.tokenFile, '/tmp/x/tv-token.txt');
      assert.equal(resolveTokenFile({ tv: { tokenFile: null } }, { configDir: '/cfg' }), path.join('/cfg', 'state', 'tv-token.txt'));
      assert.equal(resolveTokenFile({ tv: { tokenFile: 'tok.txt' } }, { configDir: '/cfg' }), path.join('/cfg', 'tok.txt'));
      const live = createTv(baseCfg({ tv: { host: mock.host, appId: 'DomofonApp.Domofon', restPort: mock.restPort } }), {});
      assert.equal(await live.isOn(), true);
    } finally {
      await mock.close();
    }
  });

  test('createRingSources: one Hikvision for the poller, webhook and mqtt sources', T, async () => {
    const hik = await startMockHikvision({ username: 'u', password: 'p', status: 'ring' });
    const cfg = baseCfg({
      hikvision: { host: '127.0.0.1', port: hik.port, username: 'u', password: 'p', timeoutMs: 1000 },
      ring: {
        cooldownSec: 25,
        sources: [
          { type: 'hikvision-callstatus', endpoint: 'callerInfo', intervalMs: 50 },
          { type: 'webhook' },
          { type: 'mqtt', url: 'mqtt://127.0.0.1:1', username: null, password: null, topic: 'a/+/b', match: 'ring' },
          { type: 'unknown-kind' },
        ],
      },
    });
    const sources = createRingSources(cfg, {});
    try {
      assert.equal(sources.length, 3);
      assert.ok(sources[0] instanceof HikvisionRingPoller);
      assert.ok(sources[1] instanceof WebhookRingSource);
      assert.ok(sources[2] instanceof MqttRingSource);
      assert.deepEqual(sources.map((s) => s.type), ['hikvision-callstatus', 'webhook', 'mqtt']);
      for (const s of sources) {
        assert.equal(typeof s.start, 'function');
        assert.equal(typeof s.stop, 'function');
        assert.equal(typeof s.on, 'function');
        assert.equal(s.state().type, s.type);
      }
      assert.equal(sources[0].endpoint, 'callerInfo');
      assert.equal(sources[0].intervalMs, 50);
      let rings = 0;
      sources[0].on('ring', () => rings++);
      sources[0].start();
      await waitFor(() => rings === 1, { timeoutMs: 3000 });
      assert.ok(hik.authorizedRequests().every((r) => r.url.startsWith('/ISAPI/VideoIntercom/callerInfo')));
    } finally {
      for (const s of sources) await s.stop();
      await hik.close();
    }
  });

  test('door and poller share one Hikvision client: after the first AUTH nothing reaches the intercom', T, async () => {
    const hik = await startMockHikvision({ username: 'u', password: 'right', lockAfterFailures: 5 });
    const cfg = baseCfg({
      hikvision: { host: '127.0.0.1', port: hik.port, username: 'u', password: 'wrong', timeoutMs: 1000 },
      door: { type: 'hikvision', doorNo: 1, label: 'Otwórz furtkę' },
      ring: { cooldownSec: 25, sources: [{ type: 'hikvision-callstatus', intervalMs: 30 }] },
    });
    const door = createDoor(cfg, {});
    const [poller] = createRingSources(cfg, {});
    try {
      assert.equal(door.hik, poller.hik, 'one shared client');
      poller.start();
      await waitFor(() => poller.state().state === 'auth-failed', { timeoutMs: 3000 });
      const n = hik.requests.length;
      assert.equal(hik.stats.authFailed, 1, 'exactly one failed login');
      // the user presses „Otwórz furtkę” several times at the next ring
      for (let i = 0; i < 6; i++) {
        await assert.rejects(door.open(), (err) => {
          assert.equal(err.code, 'AUTH_LOCKED');
          assert.equal(err.message, HIK_AUTH_LOCKED_MSG);
          return true;
        });
      }
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(hik.requests.length, n, 'zero requests after the first AUTH (door and poller)');
      assert.equal(hik.stats.authFailed, 1);
      assert.equal(hik.locked, false, 'the intercom account never locks');
      assert.equal(hik.doorOpens.length, 0);
      assert.equal(door.state().error, HIK_AUTH_LOCKED_MSG);
      // resume() (explicit) lifts the latch: one new attempt, then latched again
      poller.resume();
      await waitFor(() => hik.stats.authFailed === 2 && poller.state().state === 'auth-failed', { timeoutMs: 3000 });
      const m = hik.requests.length;
      await assert.rejects(door.open(), (err) => err.code === 'AUTH_LOCKED');
      assert.equal(hik.requests.length, m);
    } finally {
      poller.stop();
      await hik.close();
    }
  });

  test('a door press with a wrong password latches the client: the poller then stops without a request', T, async () => {
    const hik = await startMockHikvision({ username: 'u', password: 'right' });
    const cfg = baseCfg({
      hikvision: { host: '127.0.0.1', port: hik.port, username: 'u', password: 'wrong', timeoutMs: 1000 },
      door: { type: 'hikvision', doorNo: 1 },
      ring: { cooldownSec: 25, sources: [{ type: 'hikvision-callstatus', intervalMs: 30 }] },
    });
    const door = createDoor(cfg, {});
    const [poller] = createRingSources(cfg, {});
    try {
      await assert.rejects(door.open(), (err) => err.code === 'AUTH');
      const n = hik.requests.length;
      poller.start();
      await waitFor(() => poller.state().state === 'auth-failed', { timeoutMs: 3000 });
      assert.equal(hik.requests.length, n, 'the poller made no request');
      assert.equal(hik.stats.authFailed, 1);
    } finally {
      poller.stop();
      await hik.close();
    }
  });

  test('WebhookRingSource state and trigger()', T, () => {
    const w = new WebhookRingSource();
    assert.deepEqual(w.state(), { type: 'webhook', state: 'stopped', lastStatus: null, error: null });
    w.start();
    let ev = null;
    w.on('ring', (e) => (ev = e));
    assert.equal(w.trigger(), true);
    assert.equal(ev.source, 'webhook');
    assert.equal(w.state().state, 'running');
    assert.ok(w.state().lastStatus);
    w.stop();
    assert.equal(w.state().state, 'stopped');
  });

  test('createNotifier is re-exported', T, async () => {
    assert.deepEqual(await createNotifier({ onRing: [] }).onRing({}), []);
  });
});
