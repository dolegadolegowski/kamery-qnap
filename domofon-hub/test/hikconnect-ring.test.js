// Ring source "hikconnect-callstatus" (DESIGN.md §5.8): HikConnectClient.callStatus(), the
// HikConnectRingPoller, the wiring (one client shared with the door), config validation and the
// admin config API, the "no device ring source" warning, `node src/cli.js status/validate` and the
// hub started with startApp. The cloud is the mock in test/mocks/hikconnect.js on 127.0.0.1 (reached
// through the `insecureLoopback` test option); nothing here contacts Hik-Connect or a LAN address.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { HikConnectClient, HC_CS_REDROP_MS, retryAfterMs } from '../src/integrations/hikconnect.js';
import {
  HikConnectRingPoller,
  HC_RING_NO_SERIAL_MSG,
  HC_RING_BACKOFF_MS,
  HC_RING_INTERVAL_MS,
  HC_RING_WAIT_LOGIN_MSG,
} from '../src/integrations/hikconnect-ring.js';
import { createRingSources } from '../src/integrations/index.js';
import { normalizeConfig, ConfigError, RING_TYPES, DEVICE_RING_TYPES, ringSourceWarning, RING_NO_DEVICE_MSG, readConfigFile } from '../src/config.js';
import { checkPatch, PatchError, ConfigAdmin } from '../src/core/config-admin.js';
import { Controller } from '../src/core/controller.js';
import { createBus } from '../src/events.js';
import { silentLog } from '../src/log.js';
import { main as cliMain } from '../src/cli.js';
import { startApp } from '../src/main.js';
import { startMockHikConnect, md5 } from './mocks/hikconnect.js';
import { waitFor, sleep } from './mocks/util.js';

const T = { timeout: 30000 };
const ACC = 'ewa.dzwonek@example.com';
const PASS = 'Ring-Hc-Pass-4417';
const SERIAL = 'Q12345678';
const SERIAL2 = 'K11223344';
const DEVICES = [
  { deviceSerial: SERIAL, name: 'Furtka', deviceType: 'DS-KV0000-TEST(B)', lockNum: '{"1":1}' },
  { deviceSerial: SERIAL2, name: 'Panel 2', deviceType: 'DS-KV6113', lockNum: '{"1":1}' },
];
const TOKEN = 'hcring-admin-token-0123456789abcdefgh';
const VIEW = 'hcring-view-token-0123456789abcdefghi';

const dirs = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-hcring-'));
  dirs.push(d);
  return d;
}
const newStateFile = () => path.join(tmp(), 'state', 'hikconnect.json');
const readState = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** A log tree that keeps the RAW arguments (no redaction), to prove nothing secret is ever logged. */
function rawLog() {
  const lines = [];
  const at = (lvl) => (...a) => lines.push(`${lvl} ${a.map(String).join(' ')}`);
  const log = { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
  log.child = () => log;
  return log;
}

function client(mock, { file = newStateFile(), log = rawLog(), hc = {}, deps = {} } = {}) {
  const c = new HikConnectClient(
    { account: ACC, password: PASS, apiUrl: mock.httpsUrl, lock: '', ...hc },
    { stateFile: file, insecureLoopback: true, log, timeoutMs: 2000, ...deps },
  );
  c.rawLog = log;
  return c;
}

/** Fast test timings; `log` defaults to the client's raw log (one list for client + poller). */
function poller(c, opts = {}, log = c.rawLog) {
  return new HikConnectRingPoller(
    { client: c, intervalMs: 20, backoffMs: [30, 60], latchWatchMs: 30, discoverDelayMs: 0, rateMinMs: 100, localMaxMs: 200, ...opts },
    { log },
  );
}

/** No log line, error or state ever carries the URL, a sessionId, the featureCode, the serial or the password. */
function assertClean(text, mock, file) {
  for (const sid of mock.issued) assert.ok(!text.includes(sid), 'a sessionId leaked');
  assert.ok(!/sessionId=|featureCode=|\/v3\/|https?:\/\/127\.0\.0\.1:\d+\/v3/.test(text), `URL leaked: ${text}`);
  assert.ok(!text.includes(SERIAL) && !text.includes(SERIAL2), `serial leaked: ${text}`);
  assert.ok(!text.includes(PASS) && !text.includes(md5(PASS)), 'password leaked');
  if (file && fs.existsSync(file)) {
    const st = readState(file);
    assert.ok(!text.includes(st.featureCode), 'featureCode leaked');
    if (st.rfSessionId) assert.ok(!text.includes(st.rfSessionId), 'rfSessionId leaked');
  }
}
const countLines = (lines, re) => lines.filter((l) => re.test(l)).length;

// ------------------------------------------------------------------------------------ callStatus

describe('HikConnectClient.callStatus', () => {
  test('GET …/call/<serial>/status with the auth ONLY in the query, no custom header; 1/2/3/other mapping; data as a JSON string', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    try {
      const c = client(mock);
      const r1 = await c.callStatus(SERIAL);
      assert.deepEqual(r1, { status: 'idle', raw: 1, callerInfo: { buildingNo: 0, floorNo: 0, zoneNo: 0, unitNo: 0, devNo: 1, devType: 10 } });
      const [req] = mock.byKind('status');
      assert.equal(req.method, 'GET');
      assert.equal(req.path, `/v3/devconfig/v1/call/${SERIAL}/status`);
      const st = readState(c.stateFile);
      assert.deepEqual(req.query, { sessionId: st.sessionId, clientType: '55', lang: 'en-US', featureCode: st.featureCode });
      for (const h of ['sessionid', 'clienttype', 'lang', 'featurecode']) assert.equal(req.headers[h], undefined, `header ${h} must not be sent`);
      assert.equal(mock.byKind('login').length, 1);
      for (const [n, want] of [[2, 'ring'], [3, 'onCall'], [0, 'unknown'], [9, 'unknown'], [1, 'idle']]) {
        mock.setCallStatus(n);
        const r = await c.callStatus(SERIAL);
        assert.equal(r.status, want, `callStatus ${n}`);
        assert.equal(r.raw, n);
      }
      // lenient: data as an object, callStatus as a numeric string; callerInfo keeps numbers only
      mock.queueStatus({ status: 200, body: { meta: { code: 200 }, data: { callStatus: '2', callerInfo: { devNo: '3', name: 'x', floorNo: null } } } });
      assert.deepEqual(await c.callStatus(SERIAL), { status: 'ring', raw: 2, callerInfo: { devNo: 3 } });
      mock.queueStatus({ status: 200, body: { meta: { code: 200 }, data: JSON.stringify({ callStatus: 'abc' }) } });
      assert.deepEqual(await c.callStatus(SERIAL), { status: 'unknown', raw: null, callerInfo: null });
      assert.equal(mock.byKind('login').length, 1, 'one session serves every call');
      assert.equal(mock.byKind('refresh').length, 0);
      assert.equal(c.stats.callStatus, 8);
      assertClean(c.rawLog.lines.join('\n'), mock, c.stateFile);
    } finally {
      await mock.close();
    }
  });

  test('mock with data as an object; a serial that is not on the account is DEVICE; a malformed serial is CONFIG without a request', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES, statusDataAsObject: true });
    try {
      const c = client(mock);
      mock.setCallStatus(2);
      assert.equal((await c.callStatus(` ${SERIAL} `)).status, 'ring', 'the serial is trimmed');
      await assert.rejects(c.callStatus('ZZ0000001'), (e) => e.code === 'DEVICE' && e.hcCode === 20002 && /kod 20002/.test(e.message));
      const n = mock.requests.length;
      for (const bad of ['G7-5', '', null, 'a'.repeat(65), 'Q12345678/1/0']) {
        await assert.rejects(c.callStatus(bad), (e) => e.code === 'CONFIG', String(bad));
      }
      assert.equal(mock.requests.length, n);
    } finally {
      await mock.close();
    }
  });

  test('meta 2003/2009: OFFLINE, not an auth problem – the session stays, nothing is renewed', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    try {
      const c = client(mock);
      await c.callStatus(SERIAL);
      const before = readState(c.stateFile);
      mock.queueStatus({ meta: 2003 }, { meta: 2009 });
      for (const code of [2003, 2009]) {
        await assert.rejects(c.callStatus(SERIAL), (e) => {
          assert.equal(e.code, 'OFFLINE');
          assert.equal(e.hcCode, code);
          assert.match(e.message, new RegExp(`offline.*kod ${code}`));
          assertClean(e.message, mock);
          return true;
        });
      }
      const afterSt = readState(c.stateFile);
      assert.equal(afterSt.sessionId, before.sessionId);
      assert.equal(afterSt.exp, before.exp);
      assert.equal(mock.byKind('login').length, 1);
      assert.equal(mock.byKind('refresh').length, 0);
      assert.equal(c.state().hikconnect.status, 'unknown', 'the door status is not touched by call status errors');
    } finally {
      await mock.close();
    }
  });

  test('401 (HTTP or meta): the session is dropped ONCE and renewed by refresh on the next call; a second 401 within the window keeps it', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    let shift = 0;
    try {
      const c = client(mock, { deps: { now: () => Date.now() + shift } });
      await c.callStatus(SERIAL);
      mock.revokeSessions(); // the cloud forgot the session -> HTTP 401 {meta 401}
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'SESSION' && e.dropped === true && /odnawiam sesję/.test(e.message));
      assert.equal(readState(c.stateFile).exp, 0, 'dropped (the refresh token is kept)');
      assert.equal(mock.byKind('refresh').length, 0, 'nothing renewed inside the failing call');
      assert.equal((await c.callStatus(SERIAL)).status, 'idle');
      assert.equal(mock.byKind('refresh').length, 1, 'renewed by a refresh, not a login');
      assert.equal(mock.byKind('login').length, 1);
      // a session rejected again right after the renewal is kept (no refresh/login at the poll rate)
      mock.queueStatus({ status: 200, body: { meta: { code: 401, message: 'no permission' } } }, { status: 401, body: '' });
      for (let i = 0; i < 2; i++) {
        await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'SESSION' && e.dropped === false && /mimo odnowionej sesji/.test(e.message));
      }
      assert.ok(readState(c.stateFile).exp > Date.now(), 'kept');
      await c.callStatus(SERIAL);
      assert.equal(mock.byKind('refresh').length, 1);
      // after HC_CS_REDROP_MS a 401 may drop the session again
      shift = HC_CS_REDROP_MS + 1000;
      mock.queueStatus({ status: 401, body: { meta: { code: 401 } } });
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'SESSION' && e.dropped === true);
      await c.callStatus(SERIAL);
      assert.equal(mock.byKind('refresh').length, 2);
      assert.equal(mock.byKind('login').length, 1);
      assert.equal(countLines(c.rawLog.lines, /^warn Hik-Connect: sesja odrzucona przy odczycie stanu dzwonka/), 2);
      assertClean(c.rawLog.lines.join('\n'), mock, c.stateFile);
    } finally {
      await mock.close();
    }
  });

  test('429 (HTTP with Retry-After, or meta) is RATE; other codes DEVICE / HTTP / PARSE; no error quotes the URL or the sessionId', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    try {
      const c = client(mock);
      await c.callStatus(SERIAL);
      const cases = [
        [{ status: 429, body: { meta: { code: 429 } }, headers: { 'Retry-After': '120' } }, (e) => e.code === 'RATE' && e.retryAfterMs === 120000 && /HTTP 429.*na 2 min/.test(e.message)],
        [{ meta: 429 }, (e) => e.code === 'RATE' && e.retryAfterMs === undefined && /kod 429/.test(e.message)],
        [{ meta: 20002 }, (e) => e.code === 'DEVICE' && e.hcCode === 20002],
        [{ meta: 1 }, (e) => e.code === 'DEVICE' && /kod 1\)/.test(e.message)],
        [{ status: 500, body: 'oops' }, (e) => e.code === 'HTTP' && e.transient === true && /HTTP 500/.test(e.message)],
        [{ status: 403, body: { meta: { code: 403 } } }, (e) => e.code === 'HTTP' && e.transient === false && /HTTP 403/.test(e.message)],
        [{ status: 302, body: '' }, (e) => e.code === 'HTTP' && /HTTP 302/.test(e.message)],
        [{ status: 200, body: 'not json' }, (e) => e.code === 'PARSE'],
        [{ status: 200, body: '' }, (e) => e.code === 'PARSE'],
        [{ status: 200, body: { meta: { code: 200 } } }, (e) => e.code === 'PARSE' && /data\.callStatus/.test(e.message)],
        [{ status: 200, body: { meta: { code: 200 }, data: '{broken' } }, (e) => e.code === 'PARSE'],
        [{ status: 200, body: { meta: { code: 200 }, data: '{"callerInfo":{}}' } }, (e) => e.code === 'PARSE'],
        [{ status: 200, body: { data: '{"callStatus":2}' } }, (e) => e.code === 'PARSE'],
      ];
      for (const [item, check] of cases) {
        mock.queueStatus(item);
        await assert.rejects(c.callStatus(SERIAL), (e) => {
          assert.ok(check(e), `${JSON.stringify(item)} -> ${e.code}: ${e.message}`);
          assertClean(`${e.message} ${e.detail || ''}`, mock);
          return true;
        });
        c._rateUntil = 0; // the client-wide cool-down after a 429 has its own test (rate limits)
      }
      assert.equal(mock.byKind('login').length, 1, 'none of these renews or drops the session');
      assert.equal(mock.byKind('refresh').length, 0);
      assert.equal(readState(c.stateFile).latch, null);
    } finally {
      await mock.close();
    }
  });

  test('retryAfterMs: seconds or an HTTP date, clamped to 1 s … 10 min', () => {
    assert.equal(retryAfterMs('120'), 120000);
    assert.equal(retryAfterMs('0'), 1000);
    assert.equal(retryAfterMs('999999'), 600000);
    assert.equal(retryAfterMs(new Date(Date.now() + 30000).toUTCString(), Date.now()) >= 28000, true);
    for (const bad of [null, undefined, '', 'soon', '-5']) assert.equal(retryAfterMs(bad), null, String(bad));
  });

  test('timeouts and aborts: TIMEOUT for the budget deadline and the client timeout, ABORTED for the signal; never the URL', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    try {
      const c = client(mock, { deps: { timeoutMs: 150 } });
      await c.callStatus(SERIAL);
      mock.setDelay('status', 400);
      await assert.rejects(c.callStatus(SERIAL, { budget: { deadline: Date.now() + 80 } }), (e) => e.code === 'TIMEOUT' && e.budget === true && (assertClean(e.message, mock), true));
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'TIMEOUT' && e.transient === true && /nie odpowiedział w 0 s|nie odpowiedział/.test(e.message));
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      await assert.rejects(c.callStatus(SERIAL, { budget: { signal: ac.signal } }), (e) => e.code === 'ABORTED');
      mock.setDelay('status', 0);
      assert.equal((await c.callStatus(SERIAL)).status, 'idle');
      assert.equal(mock.byKind('login').length, 1, 'a slow status request never costs a login');
    } finally {
      await mock.close();
    }
  });

  test('latched client: AUTH once (one login), then AUTH_LOCKED without any request; login back-off: BACKOFF without any request', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    try {
      const c = client(mock, { hc: { password: 'Wrong-Pass-1' } });
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'AUTH' && e.latchCode === 1014);
      const n = mock.requests.length;
      for (let i = 0; i < 3; i++) await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'AUTH_LOCKED' && /logowanie wstrzymane/.test(e.message));
      assert.equal(mock.requests.length, n);
      assert.equal(mock.byKind('status').length, 0);
      assert.equal(mock.byKind('login').length, 1);
      assert.deepEqual(c.authState(), { configured: true, problem: null, latched: true, latchMessage: c.state().error, sessionValid: false });

      const c2 = client(mock, { deps: { backoffMs: [60000] } });
      mock.queueLogin({ status: 503, body: 'down' });
      await assert.rejects(c2.callStatus(SERIAL), (e) => e.code === 'HTTP' && /następna próba logowania za 60 s/.test(e.message));
      const m = mock.requests.length;
      await assert.rejects(c2.callStatus(SERIAL), (e) => e.code === 'BACKOFF' && e.retryAfterMs > 0);
      assert.equal(mock.requests.length, m, 'no request during the back-off');
    } finally {
      await mock.close();
    }
  });

  test('authState() and ringSerial(): configured lock, else the first cached lock; nothing sent', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    try {
      const withLock = client(mock, { hc: { lock: `${SERIAL2}/1/0` } });
      assert.equal(withLock.ringSerial(), SERIAL2);
      const auto = client(mock);
      assert.equal(auto.ringSerial(), null);
      assert.deepEqual(auto.authState(), { configured: true, problem: null, latched: false, latchMessage: null, sessionValid: false });
      assert.equal(mock.requests.length, 0);
      await auto.check();
      assert.equal(auto.ringSerial(), SERIAL, 'the first lock of the device list');
      assert.equal(auto.authState().sessionValid, true);
      const none = new HikConnectClient({ account: '', password: '' }, { stateFile: newStateFile() });
      assert.equal(none.authState().configured, false);
      assert.match(none.authState().problem, /Brak loginu lub hasła Hik-Connect/);
    } finally {
      await mock.close();
    }
  });
});

// ------------------------------------------------------------------------------------ poller

describe('HikConnectRingPoller', () => {
  test('idle -> ring emits exactly one ring per transition; ring on the first poll counts; INFO per ring; state()', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const c = client(mock);
    const p = poller(c, { serial: SERIAL });
    const rings = [];
    p.on('ring', (ev) => rings.push(ev));
    try {
      assert.equal(p.type, 'hikconnect-callstatus');
      assert.deepEqual(p.state(), { type: 'hikconnect-callstatus', state: 'stopped', lastStatus: null, lastOkAt: null, error: null });
      mock.queueStatus(2, 2, 1, 1, 2, 2, 2, 3, 2, 1, 0, 2);
      p.start();
      p.start(); // idempotent
      await waitFor(() => mock.byKind('status').length >= 14, { timeoutMs: 5000, message: 'polls' });
      p.stop();
      assert.equal(rings.length, 4, JSON.stringify(rings));
      for (const r of rings) {
        assert.equal(r.source, 'hikconnect-callstatus');
        assert.equal(r.status, 'ring');
        assert.equal(r.raw, 2);
        assert.equal(typeof r.at, 'number');
      }
      const st = p.state();
      assert.equal(st.state, 'stopped');
      assert.equal(st.lastStatus, 'idle');
      assert.ok(st.lastOkAt > 0);
      assert.equal(st.error, null);
      assert.equal(countLines(c.rawLog.lines, /^info Hik-Connect: dzwonek \(callStatus=2\)$/), 4);
      assert.equal(countLines(c.rawLog.lines, /^info Hik-Connect: odczyt stanu dzwonka działa \(stan: ring, co 1 s\)$/), 1, 'one "works" line, not one per poll');
      assert.equal(mock.byKind('login').length, 1);
      assertClean(c.rawLog.lines.join('\n') + JSON.stringify(p.state()), mock, c.stateFile);
    } finally {
      p.stop();
      await mock.close();
    }
  });

  test('a ring already going on at start() counts once; stop()/start() makes the next ringing poll count again', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const c = client(mock);
    const p = poller(c, { serial: SERIAL });
    let rings = 0;
    p.on('ring', () => rings++);
    try {
      mock.setCallStatus(2);
      p.start();
      await waitFor(() => mock.byKind('status').length >= 4, { timeoutMs: 5000 });
      assert.equal(rings, 1);
      p.stop();
      const n = mock.byKind('status').length;
      await sleep(100);
      assert.ok(mock.byKind('status').length <= n + 1, 'stop() halts polling');
      p.start();
      await waitFor(() => rings === 2, { timeoutMs: 3000, message: 'ring after restart' });
    } finally {
      p.stop();
      await mock.close();
    }
  });

  test('polls never overlap and the next one waits intervalMs after the previous one finished', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const c = client(mock);
    const p = poller(c, { serial: SERIAL, intervalMs: 30 });
    try {
      await c.callStatus(SERIAL); // session first, so only status requests are timed
      mock.setDelay('status', 60);
      p.start();
      await waitFor(() => mock.byKind('status').length >= 6, { timeoutMs: 5000 });
      p.stop();
      await sleep(150);
      assert.equal(mock.stats.statusMaxConcurrent, 1, 'never more than one status request in flight');
      const polls = mock.byKind('status').slice(1);
      for (let i = 1; i < polls.length; i++) assert.ok(polls[i].at - polls[i - 1].at >= 85, `gap ${polls[i].at - polls[i - 1].at} ms`);
    } finally {
      p.stop();
      await mock.close();
    }
  });

  test('device offline (2003/2009): state error, back-off, ONE warning for many failed polls, a new one when the error changes; recovery logged once', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const c = client(mock);
    const p = poller(c, { serial: SERIAL, backoffMs: [20, 40] });
    const errorsAt = [];
    p.on('state', (s) => s.state === 'error' && errorsAt.push(Date.now()));
    try {
      p.start();
      await waitFor(() => p.state().lastOkAt, { timeoutMs: 3000 });
      mock.queueStatus(...Array(6).fill({ meta: 2003 }), { meta: 2009 }, { meta: 2009 });
      await waitFor(() => errorsAt.length >= 6, { timeoutMs: 3000, message: 'offline polls' });
      const st = p.state();
      assert.equal(st.state, 'error');
      assert.match(st.error, /Domofon jest niedostępny w Hik-Connect.*kod 2003/);
      assert.equal(st.lastStatus, 'idle', 'the last good status is kept');
      for (let i = 2; i < errorsAt.length; i++) assert.ok(errorsAt[i] - errorsAt[i - 1] >= 35, `backoff ${errorsAt[i] - errorsAt[i - 1]}`);
      await waitFor(() => p.state().state === 'running' && p.state().error === null, { timeoutMs: 3000, message: 'recovery' });
      const lines = c.rawLog.lines;
      assert.equal(countLines(lines, /^warn Hik-Connect \(dzwonek\): .*kod 2003/), 1, lines.join('\n'));
      assert.equal(countLines(lines, /^warn Hik-Connect \(dzwonek\): .*kod 2009/), 1);
      assert.match(lines.find((l) => /kod 2003/.test(l)), /– ponowienie za 1 s$/);
      assert.equal(countLines(lines, /odczyt stanu dzwonka działa/), 2, 'start + recovery');
      assert.equal(mock.byKind('login').length, 1);
      assert.equal(mock.byKind('refresh').length, 0, 'offline never touches the session');
      assertClean(lines.join('\n') + JSON.stringify(p.state()), mock, c.stateFile);
    } finally {
      p.stop();
      await mock.close();
    }
  });

  test('the same error is repeated at most every warnRepeatMs, with the number of failed polls in between', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const c = client(mock);
    const p = poller(c, { serial: SERIAL, backoffMs: [15], warnRepeatMs: 250 });
    try {
      mock.queueStatus(...Array(200).fill({ status: 500, body: 'down' }));
      p.start();
      await sleep(400);
      p.stop();
      const warns = c.rawLog.lines.filter((l) => /^warn Hik-Connect \(dzwonek\)/.test(l));
      const fails = mock.byKind('status').length;
      assert.ok(fails >= 10, `fails ${fails}`);
      assert.equal(warns.length, 2, warns.join('\n'));
      assert.match(warns[0], /\(HTTP 500\) – ponowienie za 1 s$/);
      assert.match(warns[1], /\(HTTP 500\) \(od poprzedniego wpisu jeszcze \d+ nieudanych odczytów\) – ponowienie za 1 s$/);
    } finally {
      p.stop();
      await mock.close();
    }
  });

  test('session rejected (401): dropped once, renewed on the next poll (refresh, no login); a repeated rejection backs off without renewing', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const c = client(mock);
    const p = poller(c, { serial: SERIAL, rateMinMs: 150 });
    try {
      p.start();
      await waitFor(() => p.state().lastOkAt, { timeoutMs: 3000 });
      mock.revokeSessions();
      await waitFor(() => mock.byKind('refresh').length === 1 && p.state().state === 'running' && p.state().error === null, { timeoutMs: 3000, message: 'renewed' });
      assert.equal(mock.byKind('login').length, 1);
      // the renewed session is rejected too: kept, the poller waits >= rateMinMs between tries
      mock.queueStatus(...Array(3).fill({ status: 401, body: { meta: { code: 401 } } }));
      const n = mock.byKind('status').length;
      await waitFor(() => mock.byKind('status').length >= n + 3, { timeoutMs: 3000 });
      const s = mock.byKind('status').slice(n);
      assert.ok(s[2].at - s[1].at >= 140, `wait ${s[2].at - s[1].at}`);
      assert.match(p.state().error || '', /mimo odnowionej sesji/);
      await waitFor(() => p.state().state === 'running', { timeoutMs: 3000 });
      assert.equal(mock.byKind('refresh').length, 1, 'only one renewal');
      assert.equal(mock.byKind('login').length, 1);
      assertClean(c.rawLog.lines.join('\n'), mock, c.stateFile);
    } finally {
      p.stop();
      await mock.close();
    }
  });

  test('a rejected login during polling latches: auth-failed, no request at all; resumes only after the latch is cleared AND a session exists (CLI --force)', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const c = client(mock);
    const p = poller(c, { serial: SERIAL });
    const states = [];
    p.on('state', (s) => states.push(s.state));
    try {
      p.start();
      await waitFor(() => p.state().lastOkAt, { timeoutMs: 3000 });
      mock.revokeSessions(); // 401 -> drop -> refresh refused -> login refused (1014) -> latch
      mock.queueRefresh(1001);
      mock.queueLogin(1014);
      await waitFor(() => p.state().state === 'auth-failed', { timeoutMs: 3000, message: 'auth-failed' });
      assert.match(p.state().error, /błędne hasło \(kod 1014\).*\(logowanie wstrzymane\)$/);
      assert.equal(mock.byKind('login').length, 2, 'exactly one failed login');
      const n = mock.requests.length;
      await sleep(250); // > 8 latch watches and > 10 poll intervals
      assert.equal(mock.requests.length, n, 'no request while latched');
      assert.equal(countLines(c.rawLog.lines, /^error Hik-Connect \(dzwonek\): odczyt stanu wstrzymany/), 1);
      p.start(); // start() does not bypass the latch
      await sleep(60);
      assert.equal(mock.requests.length, n);

      // the user runs `node src/cli.js hikconnect --force` (another client on the same state file)
      const cli = client(mock, { file: c.stateFile, log: rawLog(), hc: { lock: `${SERIAL}/1/0` } });
      const info = await cli.check({ force: true });
      assert.equal(info.status, 'ok', info.error);
      assert.equal(mock.byKind('login').length, 3, 'the forced login is the only new one');
      await waitFor(() => p.state().state === 'running' && p.state().error === null, { timeoutMs: 3000, message: 'resumed' });
      await waitFor(() => mock.byKind('status').length > 3, { timeoutMs: 3000 });
      assert.equal(mock.byKind('login').length, 3, 'the poller itself never logged in after the latch');
      assert.ok(states.includes('auth-failed'));
      assert.match(c.rawLog.lines.join('\n'), /logowanie znów działa – wznawiam odczyt stanu dzwonka/);
      assertClean(c.rawLog.lines.join('\n'), mock, c.stateFile);
    } finally {
      p.stop();
      await mock.close();
    }
  });

  test('latched before start: zero requests; latch cleared without a session -> waits (no login by the poller)', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const file = newStateFile();
    try {
      mock.queueLogin(1015);
      const c = client(mock, { file });
      await c.check(); // latched (1015: account locked / captcha)
      assert.equal(c.authState().latched, true);
      const n = mock.requests.length;
      const p = poller(c, { serial: SERIAL });
      p.start();
      await waitFor(() => p.state().state === 'auth-failed', { timeoutMs: 2000 });
      assert.match(p.state().error, /kod 1015/);
      // clear the latch in the state file without logging in (as a forced check that has not logged in yet)
      const st = readState(file);
      st.latch = null;
      fs.writeFileSync(file, JSON.stringify(st));
      await waitFor(() => p.state().error === HC_RING_WAIT_LOGIN_MSG, { timeoutMs: 2000, message: 'waiting for a login' });
      await sleep(150);
      assert.equal(p.state().state, 'auth-failed');
      assert.equal(mock.requests.length, n, 'the poller never makes the first login after a latch');
      // the door logs in (e.g. a wicket command): polling resumes on that session
      await c.check();
      await waitFor(() => p.state().state === 'running' && p.state().lastStatus === 'idle', { timeoutMs: 3000 });
      assert.equal(mock.byKind('login').length, 2);
      p.stop();
    } finally {
      await mock.close();
    }
  });

  test('timeouts back off and keep polling; recovery to running', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const c = client(mock);
    const p = poller(c, { serial: SERIAL, timeoutMs: 60, backoffMs: [40] });
    try {
      await c.callStatus(SERIAL);
      mock.setDelay('status', 300);
      p.start();
      await waitFor(() => p.state().state === 'error' && mock.byKind('status').length >= 4, { timeoutMs: 3000 });
      assert.match(p.state().error, /Hik-Connect nie odpowiedział/);
      mock.setDelay('status', 0);
      await waitFor(() => p.state().state === 'running' && p.state().error === null, { timeoutMs: 3000 });
      assert.equal(mock.byKind('login').length, 1);
      assert.equal(countLines(c.rawLog.lines, /^warn Hik-Connect \(dzwonek\): Hik-Connect nie odpowiedział/), 1);
      assertClean(c.rawLog.lines.join('\n'), mock, c.stateFile);
    } finally {
      p.stop();
      await mock.close();
    }
  });

  test('rate limit: the next poll waits for Retry-After (at least rateMinMs)', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const c = client(mock, { deps: { rateMinMs: 200 } });
    const p = poller(c, { serial: SERIAL, rateMinMs: 200 });
    try {
      mock.queueStatus({ status: 429, body: '', headers: { 'Retry-After': '1' } }, { meta: 429 });
      p.start();
      await waitFor(() => mock.byKind('status').length >= 3, { timeoutMs: 4000 });
      const s = mock.byKind('status');
      assert.ok(s[1].at - s[0].at >= 950, `Retry-After 1 s: ${s[1].at - s[0].at}`);
      assert.ok(s[2].at - s[1].at >= 190, `rateMinMs: ${s[2].at - s[1].at}`);
      await waitFor(() => p.state().state === 'running', { timeoutMs: 3000 });
    } finally {
      p.stop();
      await mock.close();
    }
  });

  test('serial: the option, else door.hikconnect.lock, else the first cached lock (own check after discoverDelayMs); none -> Polish error, one check per discoverEveryMs', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    try {
      const run = async (c, opts) => {
        const p = poller(c, opts);
        mock.reset();
        p.start();
        await waitFor(() => mock.byKind('status').length >= 1, { timeoutMs: 3000 });
        p.stop();
        return mock.byKind('status')[0].path;
      };
      assert.equal(await run(client(mock), { serial: SERIAL2 }), `/v3/devconfig/v1/call/${SERIAL2}/status`);
      assert.equal(await run(client(mock, { hc: { lock: `${SERIAL2}/1/0` } }), {}), `/v3/devconfig/v1/call/${SERIAL2}/status`);
      assert.equal(await run(client(mock, { hc: { lock: `${SERIAL2}/1/0` } }), { serial: SERIAL }), `/v3/devconfig/v1/call/${SERIAL}/status`, 'the option wins');

      // lock "": waits ('connecting', no error) until the locks are known, then polls the first lock's device
      const auto = client(mock);
      const p = poller(auto, { discoverDelayMs: 150 });
      mock.reset();
      p.start();
      await sleep(60);
      assert.deepEqual([p.state().state, p.state().error], ['connecting', null]);
      assert.equal(mock.requests.length, 0, 'nothing sent before discoverDelayMs (the door checks first)');
      await waitFor(() => mock.byKind('status').length >= 1, { timeoutMs: 3000 });
      p.stop();
      assert.equal(mock.byKind('status')[0].path, `/v3/devconfig/v1/call/${SERIAL}/status`);
      assert.equal(mock.byKind('list').length, 1);
      assert.equal(mock.byKind('login').length, 1);

      // the door's check already cached the locks: no own check
      const door = client(mock);
      await door.check();
      mock.reset();
      assert.equal(await run(door, { discoverDelayMs: 0 }), `/v3/devconfig/v1/call/${SERIAL}/status`);
      assert.equal(mock.byKind('list').length, 0);
      assert.equal(mock.byKind('login').length, 0);

      // no lock on the account: the Polish error, one warning, a new device list only every discoverEveryMs
      mock.setDevices([{ deviceSerial: 'CAM0000001', name: 'Kamera' }]);
      const none = client(mock);
      const q = poller(none, { discoverEveryMs: 200, backoffMs: [20] });
      mock.reset();
      q.start();
      await waitFor(() => q.state().state === 'error', { timeoutMs: 3000 });
      assert.equal(q.state().error, `${HC_RING_NO_SERIAL_MSG} (Na koncie Hik-Connect nie ma zamków)`);
      await sleep(330);
      q.stop();
      assert.equal(mock.byKind('list').length, 2, `lists: ${mock.byKind('list').length}`);
      assert.equal(mock.byKind('status').length, 0);
      assert.equal(countLines(none.rawLog.lines, /^warn Hik-Connect \(dzwonek\): Nie wiadomo, który domofon odpytywać/), 1);
    } finally {
      await mock.close();
    }
  });

  test('no client or an unconfigured client: error state, nothing sent; a throwing ring listener does not stop polling', T, async () => {
    const p0 = new HikConnectRingPoller({}, {});
    p0.start();
    assert.deepEqual([p0.state().state, p0.state().error], ['error', 'Brak klienta Hik-Connect (door.hikconnect)']);
    const bare = new HikConnectClient({ account: '', password: '' }, { stateFile: newStateFile() });
    const p1 = new HikConnectRingPoller({ client: bare, serial: SERIAL }, { log: silentLog });
    p1.start();
    await waitFor(() => p1.state().state === 'error', { timeoutMs: 2000 });
    assert.match(p1.state().error, /Brak loginu lub hasła Hik-Connect/);
    p1.stop();

    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const c = client(mock);
    const p = poller(c, { serial: SERIAL });
    p.on('ring', () => {
      throw new Error('listener boom');
    });
    try {
      mock.setCallStatus(2);
      p.start();
      await waitFor(() => mock.byKind('status').length >= 3, { timeoutMs: 3000 });
      assert.equal(p.state().state, 'running');
      assert.match(c.rawLog.lines.join('\n'), /błąd obsługi zdarzenia ring: listener boom/);
    } finally {
      p.stop();
      await mock.close();
    }
  });

  test('defaults', () => {
    assert.equal(HC_RING_INTERVAL_MS, 2000);
    assert.deepEqual([...HC_RING_BACKOFF_MS], [2000, 5000, 10000, 30000, 60000]);
    const p = new HikConnectRingPoller({ client: {} });
    assert.equal(p.intervalMs, 2000);
    assert.equal(p.timeoutMs, 5000);
  });
});

// ------------------------------------------------------------------------------------ config

function baseRaw(dir, extra = {}) {
  return {
    server: { token: TOKEN, port: 0, bind: '127.0.0.1', publicUrl: 'http://127.0.0.1:18099' },
    cameras: [{ id: 'furtka', url: '' }, { id: 'brama', url: '' }, { id: 'drzwi', url: '' }],
    mosaic: { hlsDir: path.join(dir, 'hls') },
    door: { type: 'none' },
    gate: { type: 'none' },
    ring: { sources: [{ type: 'webhook' }] },
    clients: [{ id: 'viewer', kind: 'web', token: VIEW, scopes: ['view'] }],
    discovery: { mdns: false },
    host: { preventIdleSleep: false },
    ...extra,
  };
}
const hcDoor = (hc = {}) => ({ type: 'hikconnect', hikconnect: { account: ACC, password: PASS, ...hc } });
const problemsOf = (raw) => {
  try {
    normalizeConfig(raw, { dir: '/tmp/x' });
    return [];
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return err.problems;
  }
};

describe('config: ring source hikconnect-callstatus', () => {
  test('type list, defaults, interval range, serial rules', () => {
    assert.ok(RING_TYPES.includes('hikconnect-callstatus'));
    assert.deepEqual([...DEVICE_RING_TYPES], ['hikvision-callstatus', 'hikconnect-callstatus', 'mqtt']);
    const cfg = normalizeConfig(baseRaw('/tmp/x', { door: hcDoor({ lock: `${SERIAL}/1/0` }), ring: { sources: [{ type: 'webhook' }, { type: 'hikconnect-callstatus' }] } }), { dir: '/tmp/x' });
    assert.deepEqual(cfg.ring.sources[1], { type: 'hikconnect-callstatus', intervalMs: 2000, serial: null });
    const src = (s) => baseRaw('/tmp/x', { door: hcDoor(), ring: { sources: [{ type: 'hikconnect-callstatus', ...s }] } });
    assert.equal(normalizeConfig(src({ intervalMs: 1000, serial: ` ${SERIAL} ` }), { dir: '/tmp/x' }).ring.sources[0].serial, SERIAL);
    assert.equal(normalizeConfig(src({ intervalMs: '60000' }), { dir: '/tmp/x' }).ring.sources[0].intervalMs, 60000);
    assert.equal(normalizeConfig(src({ serial: '' }), { dir: '/tmp/x' }).ring.sources[0].serial, null);
    assert.equal(normalizeConfig(src({ serial: 123456789 }), { dir: '/tmp/x' }).ring.sources[0].serial, '123456789');
    assert.ok(problemsOf(src({ intervalMs: 999 })).includes('ring.sources[0].intervalMs: wartość musi wynosić co najmniej 1000'));
    assert.ok(problemsOf(src({ intervalMs: 60001 })).includes('ring.sources[0].intervalMs: wartość może wynosić najwyżej 60000'));
    for (const bad of ['G7-5', `${SERIAL}/1/0`, 'a'.repeat(65), 'G 75']) {
      const ps = problemsOf(src({ serial: bad }));
      assert.ok(ps.some((p) => p.startsWith('ring.sources[0].serial: oczekiwano numeru seryjnego')), bad);
      assert.ok(!ps.join('\n').includes(bad), 'problems never quote the value');
    }
    assert.ok(problemsOf(src({ serial: { x: 1 } })).includes('ring.sources[0].serial: oczekiwano tekstu'));
  });

  test('the Hik-Connect account is required for the source, also when the door is not hikconnect (no duplicate problems)', () => {
    const p0 = problemsOf(baseRaw('/tmp/x', { ring: { sources: [{ type: 'webhook' }, { type: 'hikconnect-callstatus' }] } }));
    assert.ok(p0.some((p) => p.startsWith('door.hikconnect.account: wymagany login konta Hik-Connect') && p.includes('źródła dzwonka hikconnect-callstatus, ring.sources[1]')), p0.join('\n'));
    assert.ok(p0.some((p) => p.startsWith('door.hikconnect.password: wymagane hasło') && p.includes('hikconnect-callstatus')));
    const p1 = problemsOf(baseRaw('/tmp/x', { door: { type: 'none', hikconnect: { account: ACC } }, ring: { sources: [{ type: 'hikconnect-callstatus' }] } }));
    assert.deepEqual(p1.map((p) => p.split(':')[0]), ['door.hikconnect.password']);
    const ok = normalizeConfig(baseRaw('/tmp/x', { door: { type: 'none', hikconnect: { account: ACC, password: PASS } }, ring: { sources: [{ type: 'hikconnect-callstatus' }] } }), { dir: '/tmp/x' });
    assert.equal(ok.door.type, 'none');
    assert.equal(ok.door.hikconnect.account, ACC);
    const p2 = problemsOf(baseRaw('/tmp/x', { door: { type: 'hikconnect' }, ring: { sources: [{ type: 'hikconnect-callstatus' }] } }));
    assert.equal(p2.filter((p) => p.startsWith('door.hikconnect.account')).length, 1, 'one problem per field');
    assert.match(p2.find((p) => p.startsWith('door.hikconnect.account')), /wymagane dla door\.type=hikconnect/);
    // configs without the source are unchanged (no hikconnect block appears)
    assert.equal('hikconnect' in normalizeConfig(baseRaw('/tmp/x'), { dir: '/tmp/x' }).door, false);
  });

  test('ringSourceWarning: only when no source sees the button', () => {
    assert.equal(ringSourceWarning(['webhook']), RING_NO_DEVICE_MSG);
    assert.equal(ringSourceWarning([]), RING_NO_DEVICE_MSG);
    assert.equal(ringSourceWarning(undefined), RING_NO_DEVICE_MSG);
    for (const t of DEVICE_RING_TYPES) assert.equal(ringSourceWarning(['webhook', t]), null, t);
    assert.match(RING_NO_DEVICE_MSG, /^Dzwonek z domofonu nie jest podłączony – /);
    assert.match(RING_NO_DEVICE_MSG, /hikconnect-callstatus/);
  });

  test('admin config API (the Portal flow): a new hikconnect-callstatus source with intervalMs/serial is patchable; other keys are not', async () => {
    checkPatch({ ring: { sources: [{ $keep: true }, { type: 'hikconnect-callstatus', intervalMs: 2000, serial: SERIAL }] } });
    checkPatch({ ring: { sources: [{ type: 'webhook' }, { type: 'hikconnect-callstatus' }] } });
    assert.throws(() => checkPatch({ ring: { sources: [{ type: 'hikconnect-callstatus', url: 'https://x' }] } }), (e) => e instanceof PatchError && e.body.error === 'forbidden-key' && e.body.key === 'ring.sources[0].url');
    assert.throws(() => checkPatch({ ring: { sources: [{ type: 'mqtt' }] } }), (e) => e instanceof PatchError && /hikconnect-callstatus/.test(e.body.reason));
    const dir = tmp();
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify(baseRaw(dir, { door: hcDoor({ lock: `${SERIAL}/1/0` }) })), { mode: 0o600 });
    const ca = new ConfigAdmin({ file, cfg: normalizeConfig(readConfigFile(file).raw, { dir }), log: silentLog });
    const r = await ca.apply({ patch: { ring: { sources: [{ type: 'webhook' }, { type: 'hikconnect-callstatus' }] } }, source: 'portal' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const saved = normalizeConfig(readConfigFile(file).raw, { dir });
    assert.deepEqual(saved.ring.sources.map((s) => s.type), ['webhook', 'hikconnect-callstatus']);
    assert.equal(saved.ring.sources[1].intervalMs, 2000);
    // without a Hik-Connect account the patch is refused (422)
    const d2 = tmp();
    const file2 = path.join(d2, 'config.json');
    fs.writeFileSync(file2, JSON.stringify(baseRaw(d2)), { mode: 0o600 });
    const ca2 = new ConfigAdmin({ file: file2, cfg: normalizeConfig(baseRaw(d2), { dir: d2 }), log: silentLog });
    const r2 = await ca2.apply({ patch: { ring: { sources: [{ type: 'hikconnect-callstatus' }] } }, source: 'portal' });
    assert.equal(r2.status, 422);
    assert.ok(r2.body.problems.some((p) => p.startsWith('door.hikconnect.account')), JSON.stringify(r2.body));
  });
});

// ------------------------------------------------------------------------------------ wiring

describe('wiring: one Hik-Connect client for the door and the ring source', () => {
  test('createRingSources: deps.hikconnectClient is used by every hikconnect-callstatus source; without it one own client (state file next to the config)', () => {
    const cfg = normalizeConfig(
      baseRaw('/tmp/x', {
        door: { type: 'none', hikconnect: { account: ACC, password: PASS } },
        ring: { sources: [{ type: 'hikconnect-callstatus' }, { type: 'webhook' }, { type: 'hikconnect-callstatus', serial: SERIAL2, intervalMs: 5000 }] },
      }),
      { dir: '/tmp/x' },
    );
    const shared = new HikConnectClient(cfg.door.hikconnect, { stateFile: newStateFile() });
    const s1 = createRingSources(cfg, { hikconnectClient: shared });
    assert.deepEqual(s1.map((s) => s.type), ['hikconnect-callstatus', 'webhook', 'hikconnect-callstatus']);
    assert.ok(s1[0] instanceof HikConnectRingPoller);
    assert.equal(s1[0].client, shared);
    assert.equal(s1[2].client, shared);
    assert.equal(s1[0].ownsClient, false);
    assert.equal(s1[0].intervalMs, 2000);
    assert.equal(s1[0].serial, null);
    assert.equal(s1[2].serial, SERIAL2);
    assert.equal(s1[2].intervalMs, 5000);
    const dir = tmp();
    const s2 = createRingSources(cfg, { configDir: dir, hikconnectRing: { intervalMs: 50 } });
    assert.ok(s2[0].client instanceof HikConnectClient);
    assert.equal(s2[0].client, s2[2].client, 'one client for all sources');
    assert.equal(s2[0].client.stateFile, path.join(dir, 'state', 'hikconnect.json'));
    assert.equal(s2[0].ownsClient, true);
    assert.equal(s2[0].intervalMs, 50, 'test options win');
  });

  test('controller state: ring.warning only without a device source', () => {
    const cfg = normalizeConfig(baseRaw('/tmp/x'), { dir: '/tmp/x' });
    const src = (type) => ({ type, on() {}, off() {}, start() {}, stop() {}, state: () => ({ type, state: 'running', lastStatus: 'idle', error: null }) });
    const c0 = new Controller({ cfg, bus: createBus(), ringSources: [src('webhook')] });
    assert.equal(c0.state().ring.warning, RING_NO_DEVICE_MSG);
    const c1 = new Controller({ cfg, bus: createBus(), ringSources: [src('webhook'), src('hikconnect-callstatus')] });
    assert.equal(c1.state().ring.warning, null);
    assert.deepEqual(c1.state().ring.sources[1], { type: 'hikconnect-callstatus', state: 'running', lastStatus: 'idle', error: null });
  });
});

// ------------------------------------------------------------------------------------ hub + CLI

function capture() {
  let text = '';
  const w = new Writable({
    write(chunk, enc, cb) {
      text += chunk;
      cb();
    },
  });
  return { w, get text() {
    return text;
  } };
}

async function runCli(args, extraIo = {}) {
  const out = capture();
  const err = capture();
  const code = await cliMain(args, { stdout: out.w, stderr: err.w, env: { ...process.env, DOMOFON_CONFIG: '' }, ...extraIo });
  return { code, out: out.text, err: err.text, all: out.text + err.text };
}

function request(port, method, p, { token } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, agent: false, headers: token ? { 'X-Domofon-Token': token } : {} }, (res) => {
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
    req.end();
  });
}

function writeConfig(dir, raw) {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(raw, null, 2), { mode: 0o600 });
  return file;
}

describe('hub (startApp) and CLI', () => {
  test('door + ring source share ONE client: exactly one login; a cloud ring reaches the controller; /api/state and `status` show the source; no secret anywhere', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const dir = tmp();
    const file = writeConfig(dir, baseRaw(dir, { door: hcDoor({ apiUrl: mock.httpsUrl, lock: `${SERIAL}/1/0` }), ring: { cooldownSec: 0, sources: [{ type: 'webhook' }, { type: 'hikconnect-callstatus' }] } }));
    const log = rawLog();
    const integrationDeps = { hikconnect: { insecureLoopback: true, startDelayMs: 20 }, hikconnectRing: { intervalMs: 40 } };
    const app = await startApp({ configPath: file, log, integrationDeps });
    try {
      await waitFor(() => mock.byKind('list').length === 1 && mock.byKind('status').length >= 3, { timeoutMs: 5000, message: 'door check + polls' });
      assert.equal(mock.byKind('login').length, 1, 'one login for the door and the ring source together');
      assert.equal(mock.byKind('status')[0].path, `/v3/devconfig/v1/call/${SERIAL}/status`, 'serial from door.hikconnect.lock');
      const s = await request(app.port, 'GET', '/api/state', { token: VIEW });
      assert.equal(s.status, 200);
      assert.equal(s.json.ring.warning, null);
      assert.deepEqual(s.json.ring.sources.find((x) => x.type === 'hikconnect-callstatus'), { type: 'hikconnect-callstatus', state: 'running', lastStatus: 'idle', error: null });
      assert.ok(!s.text.includes(SERIAL) && !s.text.includes(ACC), '/api/state has no serial and no account');
      const st = await runCli(['status', '--config', file, '--hub', `http://127.0.0.1:${app.port}`]);
      assert.equal(st.code, 0, st.all);
      assert.match(st.out, /źródło hikconnect-callstatus: running \(stan: idle\)/);
      assert.match(st.out, /źródło webhook: running/);
      assert.ok(!/UWAGA/.test(st.out));
      // the button is pressed: the cloud reports ringing
      mock.setCallStatus(2);
      await waitFor(async () => (await request(app.port, 'GET', '/api/state', { token: VIEW })).json.ring.lastSource === 'hikconnect-callstatus', { timeoutMs: 5000, message: 'ring' });
      mock.setCallStatus(1);
      assert.equal(log.lines.filter((l) => /^warn .*Dzwonek z domofonu nie jest podłączony/.test(l)).length, 0);
      assert.ok(log.lines.some((l) => /^info Hik-Connect: dzwonek \(callStatus=2\)$/.test(l)));
      // the wicket still works on the same session
      const o = await request(app.port, 'POST', '/api/door/open', { token: TOKEN });
      assert.equal(o.status, 200, o.text);
      assert.equal(mock.byKind('unlock').length, 1);
      assert.equal(mock.byKind('login').length, 1);
      assertClean(log.lines.join('\n') + st.all, mock, path.join(dir, 'state', 'hikconnect.json'));
    } finally {
      await app.stop();
      await mock.close();
    }
  });

  test('door.enabled false (hub 1.3.0): the Hik-Connect session keeps serving the ring source; the wicket is refused (404 DISABLED) without an unlock', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const dir = tmp();
    const door = { ...hcDoor({ apiUrl: mock.httpsUrl, lock: `${SERIAL}/1/0` }), enabled: false };
    const file = writeConfig(dir, baseRaw(dir, { door, ring: { cooldownSec: 0, sources: [{ type: 'webhook' }, { type: 'hikconnect-callstatus' }] } }));
    const log = rawLog();
    const integrationDeps = { hikconnect: { insecureLoopback: true, startDelayMs: 20 }, hikconnectRing: { intervalMs: 40 } };
    const app = await startApp({ configPath: file, log, integrationDeps });
    try {
      await waitFor(() => mock.byKind('status').length >= 3, { timeoutMs: 5000, message: 'ring polls' });
      assert.equal(mock.byKind('login').length, 1, 'the door client is built and logs in once for the ring source');
      const s = await request(app.port, 'GET', '/api/state', { token: VIEW });
      assert.equal(s.json.door.type, 'hikconnect');
      assert.equal(s.json.door.enabled, false);
      assert.equal(s.json.door.available, false);
      assert.ok(s.json.door.hikconnect && typeof s.json.door.hikconnect.status === 'string', 'the Hik-Connect status is still reported');
      assert.equal(s.json.ring.warning, null);
      assert.equal(s.json.ring.sources.find((x) => x.type === 'hikconnect-callstatus').state, 'running');
      // the button is pressed: the ring still reaches the hub
      mock.setCallStatus(2);
      await waitFor(async () => (await request(app.port, 'GET', '/api/state', { token: VIEW })).json.ring.lastSource === 'hikconnect-callstatus', { timeoutMs: 5000, message: 'ring' });
      mock.setCallStatus(1);
      // the wicket: refused by the hub, nothing reaches the cloud
      const o = await request(app.port, 'POST', '/api/door/open', { token: TOKEN });
      assert.equal(o.status, 404, o.text);
      assert.deepEqual(o.json, { ok: false, error: 'disabled', code: 'DISABLED' });
      assert.equal(mock.byKind('unlock').length, 0);
      assert.equal(mock.byKind('login').length, 1);
      // the admin view of the session still works (the client runs)
      assert.equal((await request(app.port, 'GET', '/api/admin/hikconnect', { token: TOKEN })).status, 200);
      const st = await runCli(['status', '--config', file, '--hub', `http://127.0.0.1:${app.port}`]);
      assert.equal(st.code, 0, st.all);
      assert.match(st.out, /\nFurtka: wyłączona – przycisk ukryty na telewizorach, polecenia odrzucane \(typ hikconnect\) \(Hik-Connect: [^)]+\)/);
      assert.match(st.out, /źródło hikconnect-callstatus: running/);
      assertClean(log.lines.join('\n') + st.all, mock, path.join(dir, 'state', 'hikconnect.json'));
    } finally {
      await app.stop();
      await mock.close();
    }
  });

  test('webhook only: one WARN at start, ring.warning in /api/state, UWAGA in `status`, Uwaga in `validate`', T, async () => {
    const dir = tmp();
    const file = writeConfig(dir, baseRaw(dir));
    const log = rawLog();
    const app = await startApp({ configPath: file, log });
    try {
      const warns = log.lines.filter((l) => l.startsWith('warn ') && l.includes('Dzwonek z domofonu nie jest podłączony'));
      assert.equal(warns.length, 1, log.lines.join('\n'));
      assert.equal(warns[0], `warn ${RING_NO_DEVICE_MSG}`);
      const s = await request(app.port, 'GET', '/api/state', { token: VIEW });
      assert.equal(s.json.ring.warning, RING_NO_DEVICE_MSG);
      const st = await runCli(['status', '--config', file, '--hub', `http://127.0.0.1:${app.port}`]);
      assert.equal(st.code, 0, st.all);
      assert.match(st.out, /\n {2}UWAGA: Dzwonek z domofonu nie jest podłączony – /);
      const v = await runCli(['validate', '--config', file]);
      assert.equal(v.code, 0, v.all);
      assert.match(v.out, /Uwaga: Dzwonek z domofonu nie jest podłączony/);
      assert.match(v.out, /Dzwonek: +webhook\n/);
    } finally {
      await app.stop();
    }
  });

  test('validate: the new source with its interval and device; no warning; no secret printed', T, async () => {
    const dir = tmp();
    const ok = await runCli(['validate', '--config', writeConfig(dir, baseRaw(dir, { door: hcDoor({ lock: `${SERIAL}/1/0` }), ring: { sources: [{ type: 'webhook' }, { type: 'hikconnect-callstatus' }] } }))]);
    assert.equal(ok.code, 0, ok.all);
    assert.match(ok.out, /Dzwonek: +webhook, hikconnect-callstatus \(Hik-Connect co 2000 ms, urządzenie Q12345678 z door\.hikconnect\.lock\)/);
    assert.ok(!/Dzwonek z domofonu nie jest podłączony/.test(ok.out));
    assert.ok(!ok.all.includes(PASS));
    const d2 = tmp();
    const own = await runCli(['validate', '--config', writeConfig(d2, baseRaw(d2, { door: { type: 'none', hikconnect: { account: ACC, password: PASS } }, ring: { sources: [{ type: 'hikconnect-callstatus', serial: SERIAL2, intervalMs: 3000 }] } }))]);
    assert.equal(own.code, 0, own.all);
    assert.match(own.out, /hikconnect-callstatus \(Hik-Connect co 3000 ms, urządzenie K11223344\)/);
    const d3 = tmp();
    const bad = await runCli(['validate', '--config', writeConfig(d3, baseRaw(d3, { ring: { sources: [{ type: 'hikconnect-callstatus' }] } }))]);
    assert.equal(bad.code, 2, bad.all);
    assert.match(bad.all, /door\.hikconnect\.account: wymagany login konta Hik-Connect/);
  });
});
