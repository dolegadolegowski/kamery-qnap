// SamsungTv: power probe, visibility, REST launch with retry and the WebSocket fallback,
// against the mock TV (REST + plain ws: on 127.0.0.1).
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SamsungTv, TV_UNAUTHORIZED_MSG, DEFAULT_TV_TIMINGS } from '../src/integrations/samsung-tv.js';
import { startMockTv } from './mocks/samsung-tv.js';
import { freePort } from './mocks/util.js';

const T = { timeout: 15000 };
const APP = 'DomofonApp.Domofon';
// Short timings for tests; the defaults (300 ms / 6 s / 3 s) are asserted separately.
const FAST = { pollMs: 30, visibleTimeoutMs: 600, retryAfterMs: 300, wsConnectTimeoutMs: 1500, wsReplyTimeoutMs: 300, wsVisibleTimeoutMs: 500 };

const tmpDirs = [];
function tmpTokenFile() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-tv-'));
  tmpDirs.push(d);
  return path.join(d, 'state', 'tv-token.txt');
}
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function tvFor(mock, extra = {}) {
  return new SamsungTv({
    host: mock.host,
    appId: APP,
    restPort: mock.restPort,
    wsPort: mock.wsPort,
    wsScheme: 'ws',
    wsName: 'Domofon',
    timings: FAST,
    ...extra,
  });
}

describe('SamsungTv probes', () => {
  test('defaults match DESIGN §5.3', T, () => {
    assert.equal(DEFAULT_TV_TIMINGS.isOnTimeoutMs, 1500);
    assert.equal(DEFAULT_TV_TIMINGS.pollMs, 300);
    assert.equal(DEFAULT_TV_TIMINGS.visibleTimeoutMs, 6000);
    assert.equal(DEFAULT_TV_TIMINGS.retryAfterMs, 3000);
    const tv = new SamsungTv({ host: '127.0.0.1', appId: APP });
    assert.equal(tv.restPort, 8001);
    assert.equal(tv.wsPort, 8002);
    assert.equal(tv.wsScheme, 'wss');
    assert.match(tv._wsUrl(null), /^wss:\/\/127\.0\.0\.1:8002\/api\/v2\/channels\/samsung\.remote\.control\?name=RG9tb2Zvbg%3D%3D$/);
    assert.match(tv._wsUrl('abc'), /&token=abc$/);
  });

  test('isOn: PowerState on/standby, no PowerState, TV unreachable', T, async () => {
    const mock = await startMockTv({ appId: APP, powerState: 'on' });
    try {
      const tv = tvFor(mock);
      assert.equal(await tv.isOn(), true);
      mock.setPowerState('standby');
      assert.equal(await tv.isOn(), false);
      mock.setPowerState(null);
      assert.equal(await tv.isOn(), true, 'a 200 without PowerState means on');
      mock.setRestDown(true);
      assert.equal(await tv.isOn(), false);
      assert.equal(await tv.isAppVisible(), false);
    } finally {
      await mock.close();
    }
    const port = await freePort();
    const off = new SamsungTv({ host: '127.0.0.1', appId: APP, restPort: port });
    assert.equal(await off.isOn(), false);
    assert.equal(await new SamsungTv({}).isOn(), false);
  });

  test('isAppVisible reads json.visible', T, async () => {
    const mock = await startMockTv({ appId: APP });
    try {
      const tv = tvFor(mock);
      assert.equal(await tv.isAppVisible(), false);
      mock.setVisible(true);
      assert.equal(await tv.isAppVisible(), true);
      mock.setInstalled(false);
      assert.equal(await tv.isAppVisible(), false);
      assert.ok(mock.restRequests.some((r) => r.url === '/api/v2/applications/DomofonApp.Domofon'));
    } finally {
      await mock.close();
    }
  });
});

describe('SamsungTv.launchApp', () => {
  test('REST launch: POST {} then visible -> method rest', T, async () => {
    const mock = await startMockTv({ appId: APP, visibleDelayMs: 100 });
    try {
      const r = await tvFor(mock).launchApp();
      assert.equal(r.ok, true);
      assert.equal(r.method, 'rest');
      assert.equal(r.visible, true);
      assert.equal(typeof r.ms, 'number');
      assert.equal(mock.restLaunches.length, 1);
      assert.equal(mock.restLaunches[0].body, '{}');
      assert.equal(mock.restLaunches[0].appId, APP);
      assert.equal(mock.wsConnections.length, 0);
    } finally {
      await mock.close();
    }
  });

  test('REST retry: the first POST is ignored -> second POST after retryAfterMs -> rest-retry', T, async () => {
    const mock = await startMockTv({ appId: APP, ignoreRestLaunches: 1 });
    try {
      const r = await tvFor(mock).launchApp();
      assert.equal(r.ok, true);
      assert.equal(r.method, 'rest-retry');
      assert.equal(mock.restLaunches.length, 2);
      const gap = mock.restLaunches[1].at - mock.restLaunches[0].at;
      assert.ok(gap >= FAST.retryAfterMs - 20, `retry gap ${gap}`);
      assert.ok(r.ms >= FAST.retryAfterMs - 20);
    } finally {
      await mock.close();
    }
  });

  test('not visible and no wsFallback -> ok:false after visibleTimeoutMs, never throws', T, async () => {
    const mock = await startMockTv({ appId: APP, ignoreRestLaunches: Infinity });
    try {
      const r = await tvFor(mock).launchApp();
      assert.equal(r.ok, false);
      assert.equal(r.method, 'rest-retry');
      assert.equal(r.visible, false);
      assert.equal(r.code, 'NOT_VISIBLE');
      assert.equal(typeof r.error, 'string');
      assert.equal(mock.restLaunches.length, 2, 'the REST POST is repeated exactly once');
      assert.ok(r.ms >= FAST.visibleTimeoutMs - 20);
      assert.equal(mock.wsConnections.length, 0);
    } finally {
      await mock.close();
    }
  });

  test('WS fallback: connect, save token 0600, send ed.apps.launch; next time the token is used', T, async () => {
    const mock = await startMockTv({ appId: APP, ignoreRestLaunches: Infinity, ws: { token: 'tok-ABC-123' } });
    const tokenFile = tmpTokenFile();
    try {
      const tv = tvFor(mock, { wsFallback: true, tokenFile });
      const r = await tv.launchApp();
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.method, 'ws');
      assert.equal(r.visible, true);
      assert.equal(mock.wsConnections.length, 1);
      assert.equal(mock.wsConnections[0].name, 'Domofon', 'name is base64 of wsName');
      assert.equal(mock.wsConnections[0].token, null, 'no token on the first connection');
      assert.ok(mock.wsConnections[0].url.startsWith('/api/v2/channels/samsung.remote.control?name='));
      assert.deepEqual(mock.wsMessages, [
        {
          method: 'ms.channel.emit',
          params: { event: 'ed.apps.launch', to: 'host', data: { appId: APP, action_type: 'DEEP_LINK' } },
        },
      ]);
      assert.equal(fs.readFileSync(tokenFile, 'utf8').trim(), 'tok-ABC-123');
      assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600, 'token file mode 0600');

      mock.setVisible(false);
      const r2 = await tv.launchApp();
      assert.equal(r2.ok, true);
      assert.equal(mock.wsConnections.length, 2);
      assert.equal(mock.wsConnections[1].token, 'tok-ABC-123', 'the stored token is sent');
    } finally {
      await mock.close();
    }
  });

  test('WS fallback: ms.channel.unauthorized -> TV_UNAUTHORIZED with the Polish message', T, async () => {
    const mock = await startMockTv({ appId: APP, ignoreRestLaunches: Infinity, ws: { mode: 'unauthorized' } });
    const tokenFile = tmpTokenFile();
    try {
      const r = await tvFor(mock, { wsFallback: true, tokenFile }).launchApp();
      assert.equal(r.ok, false);
      assert.equal(r.method, 'ws');
      assert.equal(r.code, 'TV_UNAUTHORIZED');
      assert.equal(r.error, TV_UNAUTHORIZED_MSG);
      assert.equal(r.error, 'Telewizor wymaga zezwolenia – naciśnij Zezwól na ekranie TV');
      assert.equal(fs.existsSync(tokenFile), false);
      assert.equal(mock.wsMessages.length, 0, 'no launch is sent without authorisation');
    } finally {
      await mock.close();
    }
  });

  test('WS fallback: timeOut event and a silent TV fail cleanly', T, async () => {
    const mock = await startMockTv({ appId: APP, ignoreRestLaunches: Infinity, ws: { mode: 'timeout' } });
    try {
      const r = await tvFor(mock, { wsFallback: true, tokenFile: tmpTokenFile() }).launchApp();
      assert.equal(r.ok, false);
      assert.equal(r.code, 'TV_TIMEOUT');
    } finally {
      await mock.close();
    }
    const silent = await startMockTv({ appId: APP, ignoreRestLaunches: Infinity, ws: { mode: 'silent' } });
    try {
      const r = await tvFor(silent, { wsFallback: true, tokenFile: tmpTokenFile(), timings: { ...FAST, wsConnectTimeoutMs: 200 } }).launchApp();
      assert.equal(r.ok, false);
      assert.equal(r.code, 'TV_TIMEOUT');
    } finally {
      await silent.close();
    }
  });

  test('app not installed -> NOT_INSTALLED immediately', T, async () => {
    const mock = await startMockTv({ appId: APP, installed: false });
    try {
      const r = await tvFor(mock, { wsFallback: true }).launchApp();
      assert.equal(r.ok, false);
      assert.equal(r.code, 'NOT_INSTALLED');
      assert.ok(r.ms < 500);
      assert.equal(mock.wsConnections.length, 0);
    } finally {
      await mock.close();
    }
  });

  test('TV off (connection refused) -> ok:false, never throws, also with wsFallback', T, async () => {
    const restPort = await freePort();
    const wsPort = await freePort();
    const tv = new SamsungTv({ host: '127.0.0.1', appId: APP, restPort, wsPort, wsScheme: 'ws', wsFallback: true, tokenFile: tmpTokenFile(), timings: FAST });
    const r = await tv.launchApp();
    assert.equal(r.ok, false);
    assert.equal(r.method, 'ws');
    assert.equal(r.code, 'NET');
    const cfgErr = await new SamsungTv({}).launchApp();
    assert.equal(cfgErr.ok, false);
    assert.equal(cfgErr.code, 'CONFIG');
  });
});
