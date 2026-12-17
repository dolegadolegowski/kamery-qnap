// Hikvision ISAPI client and the callStatus ring poller, against the mock door station.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  Hikvision,
  HikvisionRingPoller,
  DOOR_OPEN_BODY,
  HIK_AUTH_FAILED_MSG,
  POLL_BACKOFF_MS,
  parseResponseStatus,
  xmlTag,
  xmlAttrs,
} from '../src/integrations/hikvision.js';
import { startMockHikvision } from './mocks/hikvision.js';
import { sleep, waitFor, freePort } from './mocks/util.js';

const T = { timeout: 15000 };
const USER = 'domofon';
const PASS = 'pw-mock-123';

function client(mock, extra = {}) {
  return new Hikvision({ host: '127.0.0.1', port: mock.port, username: USER, password: PASS, timeoutMs: 1000, ...extra });
}

describe('XML/JSON helpers', () => {
  test('parseResponseStatus reads XML and JSON forms', T, () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?><ResponseStatus version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">' +
      '<requestURL>/x</requestURL><statusCode>4</statusCode><statusString>Invalid Operation</statusString><subStatusCode>notSupport</subStatusCode></ResponseStatus>';
    assert.deepEqual(parseResponseStatus(xml), {
      statusCode: 4,
      statusString: 'Invalid Operation',
      subStatusCode: 'notSupport',
      errorCode: null,
      errorMsg: null,
    });
    const json = '{"requestURL":"/x","statusCode":4,"statusString":"Invalid Operation","subStatusCode":"badAuthorization","errorCode":1073741827}';
    assert.equal(parseResponseStatus(json).subStatusCode, 'badAuthorization');
    assert.equal(parseResponseStatus('{"ResponseStatus":{"statusCode":1,"statusString":"OK"}}').statusCode, 1);
    assert.equal(parseResponseStatus('{"CallStatus":{"status":"idle"}}'), null);
    assert.equal(parseResponseStatus(''), null);
    assert.equal(parseResponseStatus('<DeviceInfo/>'), null);
  });

  test('xmlTag and xmlAttrs handle namespaces, entities and self-closing tags', T, () => {
    assert.equal(xmlTag('<a:model>DS &amp; X</a:model>', 'model'), 'DS & X');
    assert.equal(xmlTag('<x></x>', 'model'), null);
    assert.deepEqual(xmlAttrs('<doorNo min="1" max="2"/>', 'doorNo'), { min: '1', max: '2' });
    assert.deepEqual(xmlAttrs("<cmd opt='open,resume'></cmd>", 'cmd'), { opt: 'open,resume' });
  });
});

describe('Hikvision client', () => {
  let mock;
  before(async () => {
    mock = await startMockHikvision({ username: USER, password: PASS });
  });
  after(async () => {
    await mock.close();
  });

  test('deviceInfo parses model and firmware', T, async () => {
    const info = await client(mock).deviceInfo();
    assert.deepEqual(info, {
      model: 'DS-KV0000-TEST(B)',
      firmwareVersion: 'V0.0.0',
      firmwareReleasedDate: 'build 200101',
      serialNumber: 'DS-KV0000-TEST(B)0100000000WRMOCK0001',
    });
  });

  test('openDoor sends the exact XML body with Content-Type application/xml', T, async () => {
    const before = mock.doorOpens.length;
    const r = await client(mock).openDoor(1);
    assert.deepEqual(r, { ok: true, statusCode: 1, statusString: 'OK', subStatusCode: 'ok' });
    const opens = mock.doorOpens.slice(before);
    assert.equal(opens.length, 1, 'only the authorised request reaches the handler');
    assert.equal(opens[0].doorNo, 1);
    assert.equal(opens[0].body, '<RemoteControlDoor><cmd>open</cmd></RemoteControlDoor>');
    assert.equal(opens[0].body, DOOR_OPEN_BODY);
    assert.equal(opens[0].contentType, 'application/xml');
    const last = mock.requests[mock.requests.length - 1];
    assert.equal(last.method, 'PUT');
    assert.equal(last.path, '/ISAPI/AccessControl/RemoteControl/door/1');
  });

  test('openDoor fails with DEVICE on a ResponseStatus error under HTTP 200', T, async () => {
    mock.setDoorResponse({ httpStatus: 200, statusCode: 4, statusString: 'Invalid Operation', subStatusCode: 'notSupport' });
    try {
      await assert.rejects(client(mock).openDoor(2), (err) => {
        assert.equal(err.code, 'DEVICE');
        assert.equal(err.status, 200);
        assert.equal(err.statusCode, 4);
        assert.match(err.message, /Invalid Operation/);
        assert.match(err.message, /notSupport/);
        return true;
      });
    } finally {
      mock.setDoorResponse(null);
    }
  });

  test('openDoor: statusString OK counts as success; door out of range is DEVICE', T, async () => {
    mock.setDoorResponse({ httpStatus: 200, statusCode: '', statusString: 'OK', subStatusCode: 'ok' });
    try {
      const r = await client(mock).openDoor(1);
      assert.equal(r.ok, true);
      assert.equal(r.statusString, 'OK');
    } finally {
      mock.setDoorResponse(null);
    }
    await assert.rejects(client(mock).openDoor(5), (err) => err.code === 'DEVICE' && err.subStatusCode === 'invalidOperation');
  });

  test('openDoor: HTTP 400 with ResponseStatus is DEVICE; bad door number is CONFIG and sends nothing', T, async () => {
    mock.setDoorResponse({ httpStatus: 400, statusCode: 6, statusString: 'Invalid Content', subStatusCode: 'badXmlFormat' });
    try {
      await assert.rejects(client(mock).openDoor(1), (err) => err.code === 'DEVICE' && err.status === 400 && /badXmlFormat/.test(err.message));
    } finally {
      mock.setDoorResponse(null);
    }
    const n = mock.requests.length;
    await assert.rejects(client(mock).openDoor(0), (err) => err.code === 'CONFIG');
    await assert.rejects(client(mock).openDoor('1; rm'), (err) => err.code === 'CONFIG');
    assert.equal(mock.requests.length, n);
  });

  test('ResponseStatus badAuthorization is reported as AUTH', T, async () => {
    mock.setDoorResponse({ httpStatus: 200, statusCode: 4, statusString: 'Invalid Operation', subStatusCode: 'badAuthorization' });
    try {
      await assert.rejects(client(mock).openDoor(1), (err) => err.code === 'AUTH');
    } finally {
      mock.setDoorResponse(null);
    }
  });

  test('callStatus and callerInfo return the lowercased status', T, async () => {
    mock.setStatus('onCall');
    try {
      assert.equal(await client(mock).callStatus('callStatus'), 'oncall');
      assert.equal(await client(mock).callStatus('callerInfo'), 'oncall');
      assert.equal(await client(mock).callStatus(), 'oncall');
      const paths = mock.authorizedRequests().slice(-3).map((r) => r.url);
      assert.deepEqual(paths, [
        '/ISAPI/VideoIntercom/callStatus?format=json',
        '/ISAPI/VideoIntercom/callerInfo?format=json',
        '/ISAPI/VideoIntercom/callStatus?format=json',
      ]);
    } finally {
      mock.setStatus('idle');
    }
    await assert.rejects(client(mock).callStatus('bogus'), (err) => err.code === 'CONFIG');
  });

  test('doorCapabilities parses the door range and commands', T, async () => {
    assert.deepEqual(await client(mock).doorCapabilities(), { doorMin: 1, doorMax: 2, cmds: ['open', 'alwaysOpen', 'resume'] });
  });

  test('missing host is CONFIG; wrong password is AUTH; locked is NO_CHALLENGE', T, async () => {
    await assert.rejects(new Hikvision({}).deviceInfo(), (err) => err.code === 'CONFIG');
    await assert.rejects(client(mock, { password: 'nope' }).deviceInfo(), (err) => err.code === 'AUTH');
    mock.lock();
    try {
      await assert.rejects(client(mock).callStatus(), (err) => err.code === 'NO_CHALLENGE');
    } finally {
      mock.unlock();
    }
  });
});

describe('HikvisionRingPoller', () => {
  test('idle -> ring emits exactly one ring per transition; ring on the first poll counts', T, async () => {
    const mock = await startMockHikvision({
      username: USER,
      password: PASS,
      script: { callStatus: ['ring', 'ring', 'idle', 'idle', 'ring', 'ring', 'ring', 'oncall', 'ring', 'idle'] },
    });
    const poller = new HikvisionRingPoller({ hik: client(mock), endpoint: 'callStatus', intervalMs: 20 });
    const rings = [];
    poller.on('ring', (ev) => rings.push(ev));
    try {
      poller.start();
      await waitFor(() => mock.authorizedRequests().length >= 11, { timeoutMs: 5000, message: 'polls' });
      poller.stop();
      assert.equal(rings.length, 3, `rings: ${JSON.stringify(rings)}`);
      for (const r of rings) {
        assert.equal(r.source, 'hikvision-callstatus');
        assert.equal(r.status, 'ring');
        assert.equal(typeof r.at, 'number');
      }
      assert.equal(poller.state().lastStatus, 'idle');
      assert.equal(poller.state().state, 'stopped');
    } finally {
      poller.stop();
      await mock.close();
    }
  });

  test('polls never overlap and wait intervalMs after the previous one finishes', T, async () => {
    const mock = await startMockHikvision({ username: USER, password: PASS, delayMs: 60 });
    const poller = new HikvisionRingPoller({ hik: client(mock), intervalMs: 30 });
    try {
      poller.start();
      poller.start(); // idempotent
      await waitFor(() => mock.authorizedRequests().length >= 4, { timeoutMs: 5000 });
      poller.stop();
      await sleep(200);
      assert.equal(mock.stats.maxConcurrent, 1, 'never more than one request in flight');
      const polls = mock.authorizedRequests();
      for (let i = 1; i < polls.length; i++) {
        // the challenge leg of poll i starts >= intervalMs after the end of poll i-1
        const idx = mock.requests.indexOf(polls[i]);
        const challenge = mock.requests[idx - 1];
        assert.ok(challenge.startedAt - polls[i - 1].endedAt >= 25, `gap ${challenge.startedAt - polls[i - 1].endedAt} ms`);
      }
    } finally {
      poller.stop();
      await mock.close();
    }
  });

  test('stops completely after NO_CHALLENGE (locked) and resumes only on resume()', T, async () => {
    const mock = await startMockHikvision({ username: USER, password: PASS });
    const interval = 40;
    const poller = new HikvisionRingPoller({ hik: client(mock), intervalMs: interval });
    const states = [];
    poller.on('state', (s) => states.push(s.state));
    try {
      poller.start();
      await waitFor(() => mock.authorizedRequests().length >= 2, { timeoutMs: 3000 });
      mock.lock();
      await waitFor(() => poller.state().state === 'auth-failed', { timeoutMs: 3000 });
      const st = poller.state();
      assert.equal(st.type, 'hikvision-callstatus');
      assert.equal(st.error, HIK_AUTH_FAILED_MSG);
      assert.equal(st.error, 'Błędne hasło lub zablokowane konto domofonu – sprawdź konfigurację');
      const n = mock.requests.length;
      await sleep(interval * 6); // >= 3 intervals (and longer than the first backoff step)
      assert.equal(mock.requests.length, n, 'no request after the auth failure');
      poller.start(); // start() must not bypass the lock-out
      await sleep(interval * 4);
      assert.equal(mock.requests.length, n, 'start() does not restart after an auth failure');
      assert.equal(poller.state().state, 'auth-failed');

      mock.unlock();
      poller.resume();
      await waitFor(() => mock.requests.length > n && poller.state().state === 'running' && poller.state().error === null, {
        timeoutMs: 3000,
      });
      assert.ok(poller.state().lastOkAt > 0);
      assert.ok(states.includes('auth-failed'));
    } finally {
      poller.stop();
      await mock.close();
    }
  });

  test('stops completely after AUTH (wrong password): one challenge + one attempt only', T, async () => {
    const mock = await startMockHikvision({ username: USER, password: PASS });
    const poller = new HikvisionRingPoller({ hik: client(mock, { password: 'wrong' }), intervalMs: 30 });
    try {
      poller.start();
      await waitFor(() => poller.state().state === 'auth-failed', { timeoutMs: 3000 });
      await sleep(30 * 5);
      assert.equal(mock.requests.length, 2);
      assert.equal(mock.stats.authFailed, 1);
    } finally {
      poller.stop();
      await mock.close();
    }
  });

  test('network errors back off (configurable steps) and recover to running', T, async () => {
    const mock = await startMockHikvision({ username: USER, password: PASS });
    const poller = new HikvisionRingPoller({ hik: client(mock), intervalMs: 20, backoffMs: [100, 200, 400] });
    const errorsAt = [];
    poller.on('state', (s) => {
      if (s.state === 'error') errorsAt.push(Date.now());
    });
    try {
      mock.setNetworkFailure(true);
      const t0 = Date.now();
      poller.start();
      await waitFor(() => errorsAt.length >= 3, { timeoutMs: 3000, message: 'three errors' });
      // error #1 at ~0, #2 after 100 ms backoff, #3 after a further 200 ms
      assert.ok(errorsAt[1] - errorsAt[0] >= 90, `first backoff ${errorsAt[1] - errorsAt[0]}`);
      assert.ok(errorsAt[2] - errorsAt[1] >= 190, `second backoff ${errorsAt[2] - errorsAt[1]}`);
      assert.ok(errorsAt[2] - t0 >= 280);
      const st = poller.state();
      assert.equal(st.state, 'error');
      assert.match(st.error, /Brak połączenia/);
      mock.setNetworkFailure(false);
      await waitFor(() => poller.state().state === 'running' && poller.state().lastStatus === 'idle', { timeoutMs: 3000 });
      assert.equal(poller.state().error, null);
    } finally {
      poller.stop();
      await mock.close();
    }
  });

  test('default backoff is 1, 2, 5, 10, 30 s and the first retry waits ~1 s', T, async () => {
    assert.deepEqual([...POLL_BACKOFF_MS], [1000, 2000, 5000, 10000, 30000]);
    const port = await freePort();
    const hik = new Hikvision({ host: '127.0.0.1', port, username: USER, password: PASS, timeoutMs: 500 });
    let calls = 0;
    const orig = hik.callStatus.bind(hik);
    hik.callStatus = (ep) => {
      calls++;
      return orig(ep);
    };
    const poller = new HikvisionRingPoller({ hik, intervalMs: 20 });
    try {
      poller.start();
      await waitFor(() => poller.state().state === 'error', { timeoutMs: 2000 });
      await sleep(600);
      assert.equal(calls, 1, 'no retry before the 1 s backoff');
      await waitFor(() => calls >= 2, { timeoutMs: 2000 });
    } finally {
      poller.stop();
    }
  });

  test('timeouts are treated like network errors (back off, keep polling)', T, async () => {
    const mock = await startMockHikvision({ username: USER, password: PASS, delayMs: 300 });
    const poller = new HikvisionRingPoller({ hik: client(mock, { timeoutMs: 100 }), intervalMs: 20, backoffMs: [50] });
    try {
      poller.start();
      await waitFor(() => poller.state().state === 'error', { timeoutMs: 2000 });
      assert.match(poller.state().error, /czas/);
      mock.setDelay(0);
      await waitFor(() => poller.state().state === 'running' && poller.state().lastOkAt, { timeoutMs: 3000 });
    } finally {
      poller.stop();
      await mock.close();
    }
  });

  test('stop() halts polling, start() after stop() polls again; callerInfo endpoint', T, async () => {
    const mock = await startMockHikvision({ username: USER, password: PASS, status: 'ring' });
    const poller = new HikvisionRingPoller({ hik: client(mock), endpoint: 'callerInfo', intervalMs: 20 });
    let rings = 0;
    poller.on('ring', () => rings++);
    try {
      poller.start();
      await waitFor(() => rings === 1, { timeoutMs: 2000 });
      poller.stop();
      await sleep(60);
      const n = mock.requests.length;
      await sleep(120);
      assert.equal(mock.requests.length, n);
      assert.ok(mock.authorizedRequests().every((r) => r.url === '/ISAPI/VideoIntercom/callerInfo?format=json'));
      poller.start(); // a ring on the first poll after start counts again
      await waitFor(() => rings === 2, { timeoutMs: 2000 });
    } finally {
      poller.stop();
      await mock.close();
    }
  });

  test('a throwing ring listener does not break polling', T, async () => {
    const mock = await startMockHikvision({ username: USER, password: PASS, script: { callStatus: ['ring', 'idle', 'ring'] } });
    const poller = new HikvisionRingPoller({ hik: client(mock), intervalMs: 20 });
    let rings = 0;
    poller.on('ring', () => {
      rings++;
      throw new Error('listener failure');
    });
    try {
      poller.start();
      await waitFor(() => rings === 2, { timeoutMs: 2000 });
      assert.equal(poller.state().state, 'running');
    } finally {
      poller.stop();
      await mock.close();
    }
  });
});
