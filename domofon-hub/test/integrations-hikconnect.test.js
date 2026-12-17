// Hik-Connect cloud client and door (src/integrations/hikconnect.js, DESIGN.md §5.7) against the
// mock cloud in test/mocks/hikconnect.js (127.0.0.1, ephemeral ports, reached through the
// `insecureLoopback` test option). Nothing here contacts a real Hik-Connect server or a LAN address.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HikConnectClient,
  createHikConnectDoor,
  md5Hex,
  jwtExpMs,
  maskAccount,
  parseLockId,
  locksFromDevices,
  normalizeBaseUrl,
  credentialMessage,
  HC_BACKOFF_MS,
  HC_NO_LOCKS_MSG,
} from '../src/integrations/hikconnect.js';
import { createDoor } from '../src/integrations/index.js';
import { memoryLogger, redact } from '../src/log.js';
import { startMockHikConnect, md5, fakeJwt } from './mocks/hikconnect.js';
import { freePort, waitFor, sleep } from './mocks/util.js';

const T = { timeout: 20000 };
const ACC = 'jan.furtka@example.com';
const PASS = 'Hc-Plain-Pass-7781';
const ONE_LOCK = [
  { deviceSerial: 'Q12345678', name: 'Furtka', deviceType: 'DS-KV0000-TEST', lockNum: '{"1":1}' },
  { deviceSerial: 'CAM0000001', name: 'Kamera ogród', deviceType: 'DS-2CD2043' }, // no lockNum: not a lock device
];

const dirs = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
function stateFile() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-hc-'));
  dirs.push(d);
  return path.join(d, 'state', 'hikconnect.json');
}

/** A log object that keeps the RAW arguments (no redaction), to prove nothing secret is ever logged. */
function rawLog() {
  const lines = [];
  const at = (lvl) => (...a) => lines.push(`${lvl} ${a.map(String).join(' ')}`);
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

function client(mock, { file = stateFile(), log = rawLog(), hc = {}, deps = {} } = {}) {
  const c = new HikConnectClient(
    { account: ACC, password: PASS, apiUrl: mock.httpsUrl, lock: '', ...hc },
    { stateFile: file, insecureLoopback: true, log, timeoutMs: 2000, ...deps },
  );
  c.file = file;
  c.rawLog = log;
  return c;
}
const readState = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const mode = (f) => fs.statSync(f).mode & 0o777;

describe('helpers', () => {
  test('md5Hex, jwtExpMs, maskAccount, parseLockId, normalizeBaseUrl, credentialMessage', () => {
    assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
    assert.equal(md5Hex('zażółć'), md5('zażółć'));
    const exp = Math.floor(Date.now() / 1000) + 3600;
    assert.equal(jwtExpMs(fakeJwt(exp)), exp * 1000);
    assert.equal(jwtExpMs(fakeJwt(exp * 1000)), exp * 1000, 'an exp already in ms is kept');
    assert.equal(jwtExpMs('not-a-jwt'), null);
    assert.equal(jwtExpMs('a.b.c'), null);
    assert.equal(jwtExpMs(`x.${Buffer.from('{"sub":1}').toString('base64url')}.y`), null);
    assert.equal(jwtExpMs(null), null);
    assert.equal(maskAccount('jan.kowalski@example.com'), 'j***@example.com');
    assert.equal(maskAccount('+48600123456'), '***3456');
    assert.equal(maskAccount('abc'), '***');
    assert.equal(maskAccount(''), null);
    assert.deepEqual(parseLockId('Q12345678/1/0'), { id: 'Q12345678/1/0', deviceSerial: 'Q12345678', channel: 1, lockIndex: 0 });
    assert.deepEqual(parseLockId('AB1/010/05'), { id: 'AB1/10/5', deviceSerial: 'AB1', channel: 10, lockIndex: 5 });
    for (const bad of ['', 'Q1/1', 'Q1/1/100', 'Q1/1000/0', 'Q-1/1/0', 'Q1/a/0', null]) assert.equal(parseLockId(bad), null, String(bad));
    assert.equal(normalizeBaseUrl('https://API.Hik-Connect.com/'), 'https://api.hik-connect.com');
    assert.equal(normalizeBaseUrl('https://ius.hik-connect.com:443'), 'https://ius.hik-connect.com');
    assert.equal(normalizeBaseUrl('https://x.example:8443'), 'https://x.example:8443');
    for (const bad of ['http://api.hik-connect.com', 'https://a/b', 'https://a?x=1', 'https://u:p@a', 'https://a:0', 'https://a:70000', '']) {
      assert.equal(normalizeBaseUrl(bad), null, bad);
    }
    assert.match(credentialMessage(1014), /błędne hasło \(kod 1014\)/);
    assert.match(credentialMessage(6002), /weryfikac.*\(kod 6002\).*powiązanie terminala/);
    assert.match(credentialMessage(4242), /logowanie odrzucone \(kod 4242\)/);
  });

  test('locksFromDevices: lockNum JSON strings and objects, malformed entries skipped and logged', () => {
    const log = memoryLogger('debug');
    const locks = locksFromDevices(
      [
        { deviceSerial: 'AAA111', name: 'Furtka', deviceType: 'DS-KV0000' },
        { deviceSerial: 'BBB222', name: 'Panel 2', deviceType: 'DS-KV6113' },
        { deviceSerial: 'CCC333', name: 'Bez stanu' },
        { deviceSerial: 'DDD444', name: 'Zepsuty' },
        { deviceSerial: 'bad serial', name: 'Zły numer' },
        { deviceSerial: 'AAA111', name: 'Duplikat' },
        { deviceSerial: 'EEE555', name: 'Kamera' },
        'garbage',
        { deviceSerial: 'FFF666', name: 'Zła liczba' },
      ],
      {
        AAA111: { optionals: { lockNum: '{"1":2,"2":0}' } },
        BBB222: { optionals: { lockNum: { 2: 1 } } },
        DDD444: { optionals: { lockNum: '{not json' } },
        EEE555: { optionals: {} },
        FFF666: { optionals: { lockNum: '{"1":-1}' } },
      },
      log,
    );
    assert.deepEqual(locks.map((l) => l.id), ['AAA111/1/0', 'AAA111/1/1', 'BBB222/2/0']);
    assert.deepEqual(locks[2], { id: 'BBB222/2/0', deviceSerial: 'BBB222', deviceName: 'Panel 2', deviceType: 'DS-KV6113', channel: 2, lockIndex: 0 });
    const text = log.lines.join('\n');
    assert.match(text, /„Bez stanu” pominięte – brak informacji o stanie/);
    assert.match(text, /„Zepsuty” pominięte – nieczytelna liczba zamków/);
    assert.match(text, /„Zły numer” pominięte – nieprawidłowy numer seryjny/);
    assert.match(text, /„Zła liczba” – nieprawidłowa liczba zamków/);
    assert.ok(!/Kamera/.test(text), 'a device without lockNum is simply not a lock');
  });
});

describe('login, session and state file', () => {
  test('login: MD5 of the password, form encoding, common headers, featureCode; state file 0600 without the password', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      const c = client(mock);
      const info = await c.check();
      assert.equal(info.status, 'ok', info.error);
      const [login] = mock.byKind('login');
      assert.equal(login.method, 'POST');
      assert.equal(login.headers['content-type'], 'application/x-www-form-urlencoded');
      assert.equal(login.body, `account=${encodeURIComponent(ACC)}&password=${md5(PASS)}`);
      assert.deepEqual(login.form, { account: ACC, password: md5(PASS) });
      assert.equal(login.headers.clienttype, '55');
      assert.equal(login.headers.lang, 'en-US');
      assert.match(login.headers.featurecode, /^[0-9a-f]{32}$/);
      assert.equal(login.headers.sessionid, undefined);
      const [list] = mock.byKind('list');
      assert.equal(list.path, '/v3/userdevices/v1/devices/pagelist');
      assert.deepEqual(list.query, { groupId: '-1', limit: '100', offset: '0', filter: 'TIME_PLAN,CONNECTION,SWITCH,STATUS,STATUS_EXT,WIFI,NODISTURB,P2P,KMS,HIDDNS' });
      assert.ok(mock.issued.has(list.headers.sessionid));
      for (const r of mock.requests) {
        assert.equal(r.headers.featurecode, login.headers.featurecode, 'one featureCode for every call');
        assert.equal(r.headers.clienttype, '55');
      }
      const st = readState(c.file);
      assert.equal(mode(c.file), 0o600);
      assert.deepEqual(Object.keys(st).sort(), ['baseUrl', 'exp', 'featureCode', 'fingerprint', 'lastLoginAt', 'latch', 'locks', 'rfSessionId', 'salt', 'sessionId'].sort());
      assert.equal(st.featureCode, login.headers.featurecode);
      assert.equal(st.exp, jwtExpMs(st.sessionId));
      assert.equal(st.latch, null);
      assert.deepEqual(st.locks.items.map((l) => l.id), ['Q12345678/1/0']);
      const text = fs.readFileSync(c.file, 'utf8');
      assert.ok(!text.includes(PASS) && !text.includes(md5(PASS)) && !text.includes(ACC), 'no password, MD5 or account in the state file');
      assert.equal(redact(st.sessionId), '***', 'the sessionId is registered with the redactor');
      assert.equal(redact(st.rfSessionId), '***');
      assert.equal(redact(md5(PASS)), '***');
      assert.deepEqual(info.lock, { id: 'Q12345678/1/0', deviceName: 'Furtka', deviceSerial: 'Q12345678', channel: 1, lockIndex: 0 });
      assert.equal(info.account, 'j***@example.com');
      assert.equal(info.session.valid, true);
    } finally {
      await mock.close();
    }
  });

  test('a persisted session is reused by a new client instance (hub restart): no second login', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      const file = stateFile();
      await client(mock, { file }).check();
      assert.equal(mock.byKind('login').length, 1);
      const fc = readState(file).featureCode;
      const c2 = client(mock, { file });
      const info = await c2.check();
      assert.equal(info.status, 'ok');
      const r = await c2.open();
      assert.equal(r.ok, true);
      assert.equal(mock.byKind('login').length, 1, 'still one login');
      assert.equal(mock.byKind('refresh').length, 0);
      assert.equal(mock.byKind('unlock').length, 1);
      assert.equal(readState(file).featureCode, fc, 'featureCode is stable per installation');
      assert.ok(mock.requests.every((x) => x.headers.featurecode === fc));
    } finally {
      await mock.close();
    }
  });

  test('refresh shortly before expiry (PUT apigateway/login, no sessionId header); a valid session is not refreshed', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK, sessionTtlSec: 3600 });
    try {
      let offset = 0;
      const c = client(mock, { deps: { now: () => Date.now() + offset } });
      await c.check();
      await c.check();
      assert.equal(mock.byKind('refresh').length, 0, '1 h left: no refresh');
      const rf = readState(c.file).rfSessionId;
      offset = 55 * 60 * 1000; // 5 min left (< 10 min)
      const info = await c.check();
      assert.equal(info.status, 'ok');
      const [ref] = mock.byKind('refresh');
      assert.ok(ref, 'refreshed');
      assert.equal(ref.method, 'PUT');
      assert.equal(ref.path, '/v3/apigateway/login');
      assert.deepEqual(ref.form, { refreshSessionId: rf, featureCode: readState(c.file).featureCode });
      assert.equal(ref.headers.sessionid, undefined);
      assert.equal(ref.headers.clienttype, '55');
      assert.equal(mock.byKind('login').length, 1, 'no new login');
      const st = readState(c.file);
      assert.notEqual(st.rfSessionId, rf, 'the new refreshSessionId is kept');
      assert.equal(mock.byKind('list').at(-1).headers.sessionid, st.sessionId);
    } finally {
      await mock.close();
    }
  });

  test('a refused refresh leads to a full login; a transient one keeps a still valid session', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK, sessionTtlSec: 300 });
    try {
      // 5-min sessions are always inside the refresh margin; without the 5-min minimum interval
      // between refreshes (hikconnect-resilience.test.js) every check() refreshes
      const c = client(mock, { deps: { refreshMinIntervalMs: 0 } });
      await c.check();
      mock.queueRefresh(1001);
      const i2 = await c.check();
      assert.equal(i2.status, 'ok');
      assert.equal(mock.byKind('refresh').length, 1);
      assert.equal(mock.byKind('login').length, 2, 're-login after the refused refresh');
      mock.queueRefresh({ status: 503, body: 'busy' });
      const i3 = await c.check();
      assert.equal(i3.status, 'ok');
      assert.equal(mock.byKind('refresh').length, 2);
      assert.equal(mock.byKind('login').length, 2, '5 min left: the current session is used, no login');
      assert.match(c.rawLog.lines.join('\n'), /odświeżenie sesji nieudane .* używam bieżącej sesji/);
    } finally {
      await mock.close();
    }
  });

  test('region redirect 1100: one retry on loginArea.apiDomain, the base URL is persisted and used after a restart', T, async () => {
    const b = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    const a = await startMockHikConnect({ account: ACC, password: PASS, redirectTo: b.host });
    try {
      const file = stateFile();
      const c = client(a, { file });
      const info = await c.check();
      assert.equal(info.status, 'ok', info.error);
      assert.equal(a.byKind('login').length, 1);
      assert.equal(b.byKind('login').length, 1, 'the same login once against the region server');
      assert.deepEqual(b.byKind('login')[0].form, { account: ACC, password: md5(PASS) });
      assert.equal(a.byKind('list').length, 0);
      assert.equal(b.byKind('list').length, 1);
      assert.equal(readState(file).baseUrl, b.httpsUrl);
      assert.equal(info.baseUrl, b.httpsUrl);
      // restart, session gone on the server: refresh and login go straight to the region server
      b.queueRefresh(1001);
      const c2 = client(a, { file, deps: { now: () => Date.now() + 2 * 3600 * 1000 } });
      assert.equal((await c2.check()).status, 'ok');
      assert.equal(a.requests.length, 1, 'the global server is not asked again');
      assert.equal(b.byKind('refresh').length, 1);
      assert.equal(b.byKind('login').length, 2);
    } finally {
      await a.close();
      await b.close();
    }
  });

  test('region redirect: a second 1100 or a host outside the domain is an error with back-off, never a latch', T, async () => {
    const b = await startMockHikConnect({ redirectTo: 'elsewhere.example:443' });
    const a = await startMockHikConnect({ redirectTo: b.host });
    try {
      const c = client(a);
      const i = await c.check();
      assert.equal(i.status, 'backoff');
      assert.equal(i.latch, null);
      assert.match(i.error, /chwilowo niedostępny/);
      assert.equal(b.byKind('login').length, 1, 'exactly one redirect followed');
      const d = client(b);
      const j = await d.check();
      assert.equal(j.status, 'backoff');
      assert.equal(j.latch, null);
      assert.equal(b.byKind('login').length, 2);
      await assert.rejects(d.open(), (err) => err.code === 'BACKOFF');
      assert.equal(b.byKind('login').length, 2);
      assert.match(d.rawLog.lines.join('\n'), /przekierował logowanie poza domenę 127\.0\.0\.1/);
    } finally {
      await a.close();
      await b.close();
    }
  });

  test('state file: other credentials (fingerprint) drop session, latch and locks; a broken file is replaced', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      const file = stateFile();
      await client(mock, { file }).check();
      const st1 = readState(file);
      const c2 = client(mock, { file, hc: { apiUrl: `${mock.httpsUrl}/` } });
      c2.state();
      assert.equal(readState(file).sessionId, st1.sessionId, 'the same apiUrl with a trailing slash is the same server');
      const c3 = client(mock, { file, hc: { password: 'Other-Pass-1' } });
      assert.equal(c3.info().session.valid, false);
      const st3 = readState(file);
      assert.equal(st3.sessionId, null);
      assert.equal(st3.locks, null);
      assert.equal(st3.featureCode, st1.featureCode, 'the installation keeps its featureCode');
      assert.notEqual(st3.fingerprint, st1.fingerprint);
      fs.writeFileSync(file, '{ broken');
      const c4 = client(mock, { file });
      assert.equal((await c4.check()).status, 'ok');
      assert.match(readState(file).featureCode, /^[0-9a-f]{32}$/);
    } finally {
      await mock.close();
    }
  });
});

describe('auth latch', () => {
  for (const code of [1013, 1014, 1015, 6002, 6003, 4242]) {
    test(`login code ${code} latches; the latch survives a restart, open() makes no request; new credentials clear it`, T, async () => {
      const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
      try {
        const file = stateFile();
        mock.queueLogin(code);
        const c = client(mock, { file });
        await assert.rejects(c.open(), (err) => err.code === 'AUTH' && err.message.includes(`kod ${code}`));
        const info = c.info();
        assert.equal(info.status, 'latched');
        assert.equal(info.latch.code, code);
        assert.match(info.latch.message, new RegExp(`\\(kod ${code}\\)`));
        assert.equal(readState(file).latch.code, code, 'stored in the state file');
        assert.equal(mock.byKind('login').length, 1);
        // restart: still latched, and nothing at all is sent
        const n = mock.requests.length;
        const c2 = client(mock, { file });
        await assert.rejects(c2.open(), (err) => err.code === 'AUTH_LOCKED' && err.message.includes(`kod ${code}`) && /logowanie wstrzymane/.test(err.message));
        await assert.rejects(c2.open(), (err) => err.code === 'AUTH_LOCKED');
        assert.equal((await c2.check()).status, 'latched');
        assert.equal(mock.requests.length, n, 'zero network calls while latched');
        assert.equal(c2.state().hikconnect.status, 'latched');
        assert.match(c2.state().error, new RegExp(`kod ${code}`));
        // new credentials (another password) = another fingerprint: the latch is gone
        mock.setPassword('New-Pass-2');
        const c3 = client(mock, { file, hc: { password: 'New-Pass-2' } });
        assert.equal(c3.state().hikconnect.status, 'unknown');
        assert.equal((await c3.open()).ok, true);
        assert.equal(mock.byKind('login').length, 2);
        assert.equal(readState(file).latch, null);
      } finally {
        await mock.close();
      }
    });
  }

  test('check({force:true}) clears the latch and makes exactly one login attempt (rate-limited)', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: 'Real-Pass-9', devices: ONE_LOCK });
    try {
      const file = stateFile();
      const c = client(mock, { file });
      assert.equal((await c.check()).latch.code, 1014, 'wrong password');
      assert.equal(mock.byKind('login').length, 1);
      const f1 = await c.check({ force: true });
      assert.equal(mock.byKind('login').length, 2, 'exactly one attempt');
      assert.equal(f1.status, 'latched', 'still wrong: latched again');
      const f2 = await c.check({ force: true });
      assert.equal(mock.byKind('login').length, 2, 'a second forced attempt right away is refused');
      assert.match(f2.error, /można wymusić za \d+ s/);
      // another process (the CLI) forces with the right password: the hub's client follows the file
      mock.setPassword(PASS);
      const cli = client(mock, { file });
      const f3 = await cli.check({ force: true });
      assert.equal(f3.status, 'ok', f3.error);
      assert.equal(mock.byKind('login').length, 3);
      assert.equal(readState(file).latch, null);
      assert.equal((await c.open()).ok, true, 'the first client picks up the new session from the file');
      assert.equal(mock.byKind('login').length, 3);
    } finally {
      await mock.close();
    }
  });

  test('two concurrent checks share one login (single flight)', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      mock.setDelay('login', 100);
      const c = client(mock);
      const [a, b] = await Promise.all([c.check({ force: true }), c.check({ force: true })]);
      assert.equal(a.status, 'ok');
      assert.equal(b.status, 'ok');
      assert.equal(mock.byKind('login').length, 1);
      const c2 = client(mock);
      await Promise.all([c2.open(), c2.check()]);
      assert.equal(mock.byKind('login').length, 2, 'open() and check() share the acquisition');
    } finally {
      await mock.close();
    }
  });
});

describe('transient failures and back-off', () => {
  test('HTTP 5xx, non-JSON, timeouts and network errors back off (30 s, 1 min, …) without a latch; open() in back-off sends nothing', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      let offset = 0;
      const c = client(mock, { deps: { now: () => Date.now() + offset, timeoutMs: 300 } });
      mock.queueLogin({ status: 503, body: 'Service Unavailable' });
      await assert.rejects(c.open(), (err) => err.code === 'HTTP' && /HTTP 503/.test(err.message) && /następna próba logowania za 30 s/.test(err.message));
      let info = c.info();
      assert.equal(info.status, 'backoff');
      assert.equal(info.latch, null);
      assert.ok(info.backoffUntil > Date.now());
      const n = mock.requests.length;
      await assert.rejects(c.open(), (err) => err.code === 'BACKOFF' && /^Hik-Connect chwilowo niedostępny – spróbuj za (29|30) s$/.test(err.message));
      assert.equal(mock.requests.length, n, 'zero network calls during the back-off');
      assert.equal(c.state().hikconnect.status, 'backoff');
      offset += HC_BACKOFF_MS[0] + 1000;
      mock.queueLogin({ status: 200, body: '<html>maintenance</html>' });
      await assert.rejects(c.open(), (err) => err.code === 'PARSE' && /za 60 s/.test(err.message));
      offset += HC_BACKOFF_MS[1] + 1000;
      mock.setDelay('login', 600);
      await assert.rejects(c.open(), (err) => err.code === 'TIMEOUT' && /za 2 min/.test(err.message));
      mock.setDelay('login', 0);
      offset += HC_BACKOFF_MS[2] + 1000;
      assert.equal((await c.open()).ok, true, 'success resets the back-off');
      assert.equal(c.info().status, 'ok');
      assert.equal(readState(c.file).latch, null, 'never latched');
      // network error (nothing listens): back-off starts at 30 s again
      const dead = await freePort();
      const d = new HikConnectClient({ account: ACC, password: PASS, apiUrl: `https://127.0.0.1:${dead}` }, { stateFile: stateFile(), insecureLoopback: true, timeoutMs: 1000 });
      await assert.rejects(d.open(), (err) => err.code === 'NET' && /za 30 s/.test(err.message));
      info = d.info();
      assert.equal(info.status, 'backoff');
      assert.equal(info.latch, null);
    } finally {
      await mock.close();
    }
  });

  test('check({force:true}) skips the back-off', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      const c = client(mock, { deps: { forceMinIntervalMs: 0 } });
      mock.queueLogin({ status: 502, body: '' });
      assert.equal((await c.check()).status, 'backoff');
      assert.equal((await c.check()).status, 'backoff');
      assert.equal(mock.byKind('login').length, 1);
      assert.equal((await c.check({ force: true })).status, 'ok');
      assert.equal(mock.byKind('login').length, 2);
    } finally {
      await mock.close();
    }
  });
});

describe('locks and unlock', () => {
  test('one lock: auto-selected, unlock PUT with serial/channel/lockId and the sessionId; cached for later opens', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      const c = client(mock);
      const r = await c.open();
      assert.equal(r.ok, true);
      assert.equal(typeof r.ms, 'number');
      const [u] = mock.byKind('unlock');
      assert.equal(u.method, 'PUT');
      assert.equal(u.path, '/v3/devconfig/v1/call/Q12345678/1/remote/unlock');
      assert.deepEqual(u.query, { srcId: '1', lockId: '0', userType: '0' });
      assert.equal(u.body, '');
      assert.ok(mock.issued.has(u.headers.sessionid));
      assert.equal(u.headers.clienttype, '55');
      assert.equal(mock.byKind('list').length, 1);
      await c.open();
      assert.equal(mock.byKind('list').length, 1, 'the only lock is cached (24 h)');
      assert.equal(mock.byKind('unlock').length, 2);
      assert.deepEqual(c.state(), { type: 'hikconnect', error: null, hikconnect: { status: 'ok', lockName: 'Furtka' } });
    } finally {
      await mock.close();
    }
  });

  test('an empty 200 answers success; lockNum with several channels; paging up to the last page', T, async () => {
    const many = Array.from({ length: 230 }, (_, i) => ({ deviceSerial: `CAM${String(i).padStart(6, '0')}`, name: `Kamera ${i}` }));
    many.push({ deviceSerial: 'PANEL9', name: 'Panel', lockNum: '{"2":1}' });
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: many, unlockEmptyBody: true });
    try {
      const c = client(mock);
      assert.equal((await c.open()).ok, true);
      assert.deepEqual(mock.byKind('list').map((r) => r.query.offset), ['0', '100', '200']);
      assert.equal(mock.byKind('unlock')[0].path, '/v3/devconfig/v1/call/PANEL9/2/remote/unlock');
    } finally {
      await mock.close();
    }
  });

  test('no lock -> "nie ma zamków"; several locks -> choice error (ids and names for admins only)', T, async () => {
    const mock = await startMockHikConnect({
      account: ACC,
      password: PASS,
      devices: [
        { deviceSerial: 'CAM0000001', name: 'Kamera' },
        { deviceSerial: 'NOSTATUS1', name: 'Bez stanu', noStatus: true },
        { deviceSerial: 'BROKEN1', name: 'Zepsuty', lockNum: 'garbage' },
      ],
    });
    try {
      const log = memoryLogger('debug');
      const c = client(mock, { log });
      await assert.rejects(c.open(), (err) => err.code === 'NO_LOCK' && err.message === HC_NO_LOCKS_MSG);
      assert.equal(mock.byKind('unlock').length, 0);
      assert.match(log.lines.join('\n'), /„Zepsuty” pominięte/);
      assert.match(log.lines.join('\n'), /„Bez stanu” pominięte/);
      mock.setDevices([
        { deviceSerial: 'SER1', name: 'Furtka', lockNum: '{"1":2}' },
        { deviceSerial: 'SER2', name: 'Brama', lockNum: { 1: 1 } },
      ]);
      await assert.rejects(c.open(), (err) => err.code === 'MANY_LOCKS' && err.message === 'Na koncie Hik-Connect są 3 zamki – wybierz jeden w ustawieniach (door.hikconnect.lock)');
      assert.equal(mock.byKind('unlock').length, 0);
      const info = c.info();
      assert.equal(info.error, 'Na koncie Hik-Connect są 3 zamki – wybierz jeden w ustawieniach (door.hikconnect.lock): SER1/1/0 (Furtka), SER1/1/1 (Furtka), SER2/1/0 (Brama)');
      assert.deepEqual(info.locks.map((l) => [l.id, l.deviceName, l.channel, l.lockIndex]), [['SER1/1/0', 'Furtka', 1, 0], ['SER1/1/1', 'Furtka', 1, 1], ['SER2/1/0', 'Brama', 1, 0]]);
      assert.equal(info.lock, null);
      const st = JSON.stringify(c.state());
      assert.ok(!/SER1|SER2/.test(st), 'no serials in the view-scope state');
      assert.equal(c.state().hikconnect.status, 'error');
      const chk = await c.check();
      assert.match(chk.error, /SER2\/1\/0 \(Brama\)/);
    } finally {
      await mock.close();
    }
  });

  test('an explicit lock opens without a device list; check() reports a lock that is not on the account', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      const c = client(mock, { hc: { lock: 'ABC123/2/1' } });
      assert.equal((await c.open()).ok, true);
      assert.equal(mock.byKind('list').length, 0, 'no list call');
      assert.equal(mock.byKind('unlock')[0].path, '/v3/devconfig/v1/call/ABC123/2/remote/unlock');
      assert.equal(mock.byKind('unlock')[0].query.lockId, '1');
      const info = await c.check();
      assert.equal(info.status, 'error');
      assert.match(info.error, /nie ma na koncie Hik-Connect – dostępne: Q12345678\/1\/0 \(Furtka\)/);
      assert.equal(info.lock.id, 'ABC123/2/1');
      assert.ok(!/ABC123|Q12345678/.test(JSON.stringify(c.state())));
    } finally {
      await mock.close();
    }
  });

  test('unlock 401 (HTTP or meta.code): one new session and ONE retry; twice 401 -> error after exactly two unlocks', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      const c = client(mock, { hc: { lock: 'Q12345678/1/0' } });
      mock.queueUnlock({ status: 401, body: { meta: { code: 401, message: 'expired' } } });
      assert.equal((await c.open()).ok, true);
      assert.equal(mock.byKind('unlock').length, 2);
      assert.equal(mock.byKind('refresh').length, 1, 'the new session comes from a refresh');
      assert.equal(mock.byKind('login').length, 1);
      const [u1, u2] = mock.byKind('unlock');
      assert.notEqual(u1.headers.sessionid, u2.headers.sessionid);
      mock.queueUnlock({ status: 200, body: { meta: { code: 401 } } });
      mock.queueRefresh(1001);
      assert.equal((await c.open()).ok, true);
      assert.equal(mock.byKind('unlock').length, 4);
      assert.equal(mock.byKind('login').length, 2, 'refused refresh -> login, then the retry');
      mock.queueUnlock({ status: 401, body: '' }, { status: 401, body: '' });
      await assert.rejects(c.open(), (err) => err.code === 'DEVICE' && /mimo nowej sesji \(401\)/.test(err.message));
      assert.equal(mock.byKind('unlock').length, 6, 'exactly two unlocks');
    } finally {
      await mock.close();
    }
  });

  test('any other unlock failure is never retried (meta code, HTTP 500, non-JSON 200, timeout)', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      const c = client(mock, { hc: { lock: 'Q12345678/1/0' }, deps: { timeoutMs: 500, unlockMinMs: 0 } });
      mock.queueUnlock({ status: 200, body: { meta: { code: 2003, message: `device offline for ${ACC}` } } });
      await assert.rejects(c.open(), (err) => err.code === 'DEVICE' && /kod 2003/.test(err.message) && !err.message.includes(ACC));
      assert.equal(mock.byKind('unlock').length, 1);
      mock.queueUnlock({ status: 500, body: 'oops' });
      await assert.rejects(c.open(), (err) => err.code === 'HTTP' && /HTTP 500/.test(err.message));
      assert.equal(mock.byKind('unlock').length, 2);
      mock.queueUnlock({ status: 200, body: 'OK?' });
      await assert.rejects(c.open(), (err) => err.code === 'DEVICE' && /stan furtki nieznany/.test(err.message));
      assert.equal(mock.byKind('unlock').length, 3);
      mock.setDelay('unlock', 900);
      await assert.rejects(c.open(), (err) => err.code === 'TIMEOUT' && /stan furtki nieznany/.test(err.message));
      await sleep(1000);
      assert.equal(mock.byKind('unlock').length, 4, 'one unlock, no retry after a timeout');
      assert.equal(c.info().status, 'error');
      assert.equal(c.info().latch, null);
    } finally {
      await mock.close();
    }
  });

  test('the command budget: no request after the deadline or an abort; an unlock only with enough time left', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      const c = client(mock, { hc: { lock: 'Q12345678/1/0' } });
      await assert.rejects(c.open({ deadline: Date.now() - 1 }), (err) => err.code === 'TIMEOUT');
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(c.open({ signal: ac.signal, deadline: Date.now() + 10000 }), (err) => err.code === 'ABORTED');
      assert.equal(mock.requests.length, 0, 'nothing sent');
      await c.check(); // session
      const n = mock.requests.length;
      await assert.rejects(c.open({ deadline: Date.now() + 1500 }), (err) => err.code === 'TIMEOUT' && /Za mało czasu/.test(err.message));
      assert.equal(mock.requests.length, n, 'no unlock with 1.5 s left (2.5 s needed)');
      assert.equal((await c.open({ deadline: Date.now() + 10000 })).ok, true);
      // a slow login eats the budget: aborted, no unlock, and no back-off (the cloud did not fail)
      const d = client(mock, { hc: { lock: 'Q12345678/1/0' } });
      mock.setDelay('login', 500);
      const ac2 = new AbortController();
      setTimeout(() => ac2.abort(), 150);
      await assert.rejects(d.open({ signal: ac2.signal, deadline: Date.now() + 10000 }), (err) => err.code === 'ABORTED');
      await assert.rejects(d.open({ deadline: Date.now() + 200 }), (err) => err.code === 'TIMEOUT');
      assert.notEqual(d.info().status, 'backoff');
      assert.equal(mock.byKind('unlock').length, 1);
    } finally {
      await mock.close();
    }
  });
});

describe('secrets and the door object', () => {
  test('no password, MD5, sessionId or rfSessionId in log lines (raw and redacted), state(), info() or errors', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK, sessionTtlSec: 300 });
    try {
      const raw = rawLog();
      const mem = memoryLogger('debug');
      const both = {};
      for (const lvl of ['debug', 'info', 'warn', 'error']) both[lvl] = (...a) => (raw[lvl](...a), mem[lvl](...a));
      const file = stateFile();
      const c = client(mock, { file, log: both, deps: { forceMinIntervalMs: 0 } });
      const outputs = [];
      outputs.push(JSON.stringify(await c.check()));
      outputs.push(JSON.stringify(await c.check())); // refresh (5 min session)
      mock.queueUnlock({ status: 401, body: { meta: { code: 401, message: `token ${md5(PASS)}` } } });
      await c.open();
      mock.queueUnlock({ status: 200, body: { meta: { code: 2009, message: `${PASS} ${ACC}` } } });
      await c.open().catch((err) => outputs.push(err.message));
      mock.revokeSessions();
      mock.queueRefresh(1001);
      mock.queueLogin(1014);
      await c.open().catch((err) => outputs.push(err.message));
      outputs.push(JSON.stringify(c.info()), JSON.stringify(c.state()));
      await c.open().catch((err) => outputs.push(err.message));
      outputs.push(JSON.stringify(await c.check({ force: true })));
      const secrets = [PASS, md5(PASS), ...mock.issued];
      for (const r of mock.byKind('login')) if (r.form) secrets.push(r.form.password);
      for (const r of mock.requests) if (r.form && r.form.refreshSessionId) secrets.push(r.form.refreshSessionId);
      const everything = [...raw.lines, ...mem.lines, ...outputs].join('\n');
      for (const s of secrets) assert.ok(!everything.includes(s), `secret leaked (${s.slice(0, 6)}…)`);
      assert.ok(!outputs.join('\n').includes(ACC), 'the account appears masked only');
      assert.ok(raw.lines.length > 3);
    } finally {
      await mock.close();
    }
  });

  test('createDoor(hikconnect): door object, state file under <configDir>/state, startup check after a delay (not when latched)', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: ONE_LOCK });
    try {
      const configDir = path.dirname(path.dirname(stateFile()));
      const cfg = { door: { type: 'hikconnect', label: 'Otwórz furtkę', hikconnect: { account: ACC, password: PASS, apiUrl: mock.httpsUrl, lock: '' } } };
      const door = createDoor(cfg, { configDir, hikconnect: { insecureLoopback: true, startDelayMs: 30 } });
      assert.equal(door.type, 'hikconnect');
      assert.equal(door.label, 'Otwórz furtkę');
      assert.equal(door.client.stateFile, path.join(configDir, 'state', 'hikconnect.json'));
      assert.deepEqual(door.state(), { type: 'hikconnect', error: null, hikconnect: { status: 'unknown', lockName: null } });
      door.start();
      door.start(); // idempotent
      await waitFor(() => mock.byKind('list').length === 1, { message: 'startup check' });
      assert.equal(mock.byKind('login').length, 1);
      await waitFor(() => door.state().hikconnect.status === 'ok');
      door.stop();
      // restart with a valid session: the startup check only lists
      const door2 = createDoor(cfg, { configDir, hikconnect: { insecureLoopback: true, startDelayMs: 10 } });
      door2.start();
      await waitFor(() => mock.byKind('list').length === 2);
      assert.equal(mock.byKind('login').length, 1);
      door2.stop();
      // latched: no startup check at all
      const st = readState(door.client.stateFile);
      st.latch = { code: 1014, message: credentialMessage(1014), at: Date.now() };
      fs.writeFileSync(door.client.stateFile, JSON.stringify(st));
      const n = mock.requests.length;
      const door3 = createDoor(cfg, { configDir, hikconnect: { insecureLoopback: true, startDelayMs: 10 } });
      door3.start();
      await sleep(150);
      assert.equal(mock.requests.length, n);
      assert.equal(door3.state().hikconnect.status, 'latched');
      door3.stop();
      // a door without credentials reports it and never starts a check
      const empty = createHikConnectDoor({ type: 'hikconnect', hikconnect: {} }, { stateFile: stateFile() });
      empty.start();
      await assert.rejects(empty.open(), (err) => err.code === 'CONFIG' && /Brak loginu lub hasła/.test(err.message));
      assert.equal(empty.state().hikconnect.status, 'error');
      // a caller that skipped config validation: no fallback to another server or lock
      for (const [hc, re] of [[{ apiUrl: 'http://evil.example' }, /serwer/], [{ lock: 'not-a-lock' }, /zamek/]]) {
        const bad = new HikConnectClient({ account: ACC, password: PASS, ...hc }, { stateFile: stateFile() });
        await assert.rejects(bad.open(), (err) => err.code === 'CONFIG' && re.test(err.message));
        assert.match(bad.state().error, re);
      }
    } finally {
      await mock.close();
    }
  });
});
