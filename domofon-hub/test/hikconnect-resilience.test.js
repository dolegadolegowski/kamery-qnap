// Hik-Connect client under the ring poller (DESIGN.md §5.7/§5.8): the background login back-off that
// never blocks open(), refresh throttling inside the refresh margin, and rate limits (429) that are
// never taken for a wrong password. The cloud is the mock in test/mocks/hikconnect.js on 127.0.0.1;
// a network outage is a fetch wrapper that fails before anything is sent. A virtual clock (shared
// with the mock's session expiry) replaces minutes of waiting. Nothing here contacts Hik-Connect.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HikConnectClient, HC_BG_BACKOFF_MS, HC_REFRESH_RETRY_MS, HC_REFRESH_MIN_INTERVAL_MS, HC_RATE_MIN_MS } from '../src/integrations/hikconnect.js';
import { HikConnectRingPoller } from '../src/integrations/hikconnect-ring.js';
import { startMockHikConnect } from './mocks/hikconnect.js';
import { waitFor } from './mocks/util.js';

const T = { timeout: 60000 };
const ACC = 'adam.furtka@example.com';
const PASS = 'Resilience-Pass-9921';
const SERIAL = 'Q12345678';
const DEVICES = [{ deviceSerial: SERIAL, name: 'Furtka', deviceType: 'DS-KV0000-TEST(B)', lockNum: '{"1":1}' }];
const MIN = 60 * 1000;

const dirs = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
function stateFile() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-hcres-'));
  dirs.push(d);
  return path.join(d, 'state', 'hikconnect.json');
}

function rawLog() {
  const lines = [];
  const at = (lvl) => (...a) => lines.push(`${lvl} ${a.map(String).join(' ')}`);
  const log = { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
  log.child = () => log;
  return log;
}

/** A virtual clock shared by the client and the mock's session expiry. */
function clock() {
  const c = { t: Date.now() };
  c.now = () => c.t;
  c.add = (ms) => {
    c.t += ms;
  };
  return c;
}

/** fetch with an off switch: while `down`, every request fails like a missing network (nothing is sent). */
function netSwitch() {
  const sw = { down: false, failed: [] };
  sw.fetch = async (url, init) => {
    if (sw.down) {
      sw.failed.push(`${init.method} ${new URL(url).pathname}`);
      const err = new TypeError('fetch failed');
      err.cause = { code: 'ENOTFOUND' };
      throw err;
    }
    return fetch(url, init);
  };
  return sw;
}

function setup({ ttl = 3600, deps = {}, lock = `${SERIAL}/1/0` } = {}) {
  const ck = clock();
  const sw = netSwitch();
  const log = rawLog();
  return {
    ck,
    sw,
    log,
    async start() {
      this.mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES, sessionTtlSec: ttl, now: ck.now });
      this.c = new HikConnectClient(
        { account: ACC, password: PASS, apiUrl: this.mock.httpsUrl, lock },
        { stateFile: stateFile(), insecureLoopback: true, log, timeoutMs: 2000, fetch: sw.fetch, now: ck.now, ...deps },
      );
      return this;
    },
    count(kind) {
      return this.mock.byKind(kind).length;
    },
    budget: () => ({ deadline: Date.now() + 8000 }),
  };
}

const warns = (log, re) => log.lines.filter((l) => l.startsWith('warn ') && re.test(l)).length;

describe('background polling and open()', () => {
  test('defaults', () => {
    assert.deepEqual([...HC_BG_BACKOFF_MS], [30000, 60000, 120000]);
    assert.deepEqual([...HC_REFRESH_RETRY_MS], [30000, 60000, 120000, 300000]);
    assert.equal(HC_REFRESH_MIN_INTERVAL_MS, 5 * MIN);
    assert.equal(HC_RATE_MIN_MS, 60000);
  });

  test('a 25-min outage with an expired session: polls log in at most every 2 min, never move the back-off of open(); open() right after works', T, async () => {
    const h = await setup().start();
    const { c, ck, sw, log } = h;
    try {
      await c.callStatus(SERIAL); // login + status
      assert.equal(h.count('login'), 1);
      ck.add(61 * MIN); // the session expired (the Mac slept, the network is gone)
      sw.down = true;
      const codes = {};
      for (let t = 0; t < 25 * MIN; t += 2000) {
        const err = await c.callStatus(SERIAL).then(() => null, (e) => e);
        assert.ok(err, 'no poll can succeed without network');
        codes[err.code] = (codes[err.code] || 0) + 1;
        ck.add(2000);
      }
      const logins = sw.failed.filter((x) => x === 'POST /v3/users/login/v2').length;
      // 0, 30 s, 1.5 min, 3.5 min, then every 2 min: 14 attempts in 25 min (instead of the 30-min ladder)
      assert.ok(logins >= 12 && logins <= 15, `background logins in 25 min: ${logins}`);
      assert.ok(codes.BACKOFF > 600, JSON.stringify(codes));
      assert.equal(c.info().backoffUntil, null, 'the back-off of open() was not touched');
      assert.notEqual(c.state().hikconnect.status, 'backoff');
      assert.ok(warns(log, /logowanie nieudane/) <= 1, 'one WARN per failure streak, not one per attempt');

      // the network is back while the background back-off still runs: a poll and open() at the same moment
      sw.down = false;
      const [poll, opened] = await Promise.all([c.callStatus(SERIAL).then(() => 'ok', (e) => e.code), c.open(h.budget())]);
      assert.equal(opened.ok, true, 'open() never inherits the background back-off');
      assert.ok(poll === 'BACKOFF' || poll === 'ok', poll);
      assert.equal(h.count('unlock'), 1);
      assert.equal(h.count('refresh'), 1, 'open() renewed the session with the refresh token');
      // and the poller works again at once (the session is valid)
      assert.equal((await c.callStatus(SERIAL)).status, 'idle');
      assert.equal(c.authState().latched, false);
    } finally {
      await h.mock.close();
    }
  });

  test('a failed open() during an outage backs off open() (as before) and the polls too, but the polls stay on the short ladder', T, async () => {
    const h = await setup().start();
    const { c, ck, sw } = h;
    try {
      await c.callStatus(SERIAL);
      ck.add(61 * MIN);
      sw.down = true;
      await assert.rejects(c.open(h.budget()), (e) => e.code === 'NET' && /za 30 s/.test(e.message));
      assert.ok(c.info().backoffUntil > ck.now());
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'BACKOFF', 'the poll does not log in right after the failed open()');
      ck.add(31000);
      const before = sw.failed.length;
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'NET');
      assert.ok(sw.failed.length > before, 'the poll tried after 30 s');
      // the failed poll did not move open()'s ladder: its 30 s are over, so it tries (and backs off 1 min)
      await assert.rejects(c.open(h.budget()), (e) => e.code === 'NET' && /za 60 s/.test(e.message));
      await assert.rejects(c.open(h.budget()), (e) => e.code === 'BACKOFF');
    } finally {
      await h.mock.close();
    }
  });

  test('HikConnectRingPoller passes background: device discovery uses the background back-off too', T, async () => {
    const h = await setup({ lock: '' }).start();
    const { c, sw } = h;
    const calls = [];
    const orig = c.check.bind(c);
    c.check = (opts) => {
      calls.push(opts);
      return orig(opts);
    };
    sw.down = true;
    const p = new HikConnectRingPoller({ client: c, intervalMs: 20, backoffMs: [30], discoverDelayMs: 0, localMaxMs: 100 }, { log: h.log });
    try {
      p.start();
      await waitFor(() => calls.length >= 1 && p.state().state === 'error', { timeoutMs: 3000 });
      assert.deepEqual(calls[0], { background: true });
      assert.equal(c.info().backoffUntil, null, 'a failed discovery login never blocks open()');
    } finally {
      p.stop();
      await h.mock.close();
    }
  });
});

describe('refresh throttling', () => {
  test('refresh answering 502 inside the margin: retried after 30 s, 1 min… (not every poll), one WARN, the session is kept', T, async () => {
    const h = await setup().start();
    const { c, ck, mock, log } = h;
    try {
      await c.callStatus(SERIAL);
      ck.add(55 * MIN); // 5 min left: inside the 10-min refresh margin, still usable
      for (let i = 0; i < 40; i++) mock.queueRefresh({ status: 502, body: '<html>bad gateway</html>' });
      for (let i = 0; i < 30; i++) {
        assert.equal((await c.callStatus(SERIAL)).status, 'idle');
        ck.add(2000);
      }
      assert.equal(h.count('refresh'), 2, 'refreshes at 0 s and 30 s, the next one only after 1 min more');
      assert.equal(h.count('status'), 31);
      assert.equal(h.count('login'), 1);
      assert.equal(warns(log, /odświeżenie sesji nieudane/), 1, log.lines.join('\n'));
    } finally {
      await h.mock.close();
    }
  });

  test('short-lived sessions (9 min, always inside the margin): a refresh at most every 5 min, not on every poll', T, async () => {
    const h = await setup({ ttl: 9 * 60 }).start();
    const { c, ck } = h;
    try {
      for (let i = 0; i < 300; i++) {
        assert.equal((await c.callStatus(SERIAL)).status, 'idle');
        ck.add(2000);
      }
      // 10 virtual minutes: refreshes at 5 min and 10 min at the most (it was one per poll)
      assert.ok(h.count('refresh') >= 1 && h.count('refresh') <= 2, `refreshes: ${h.count('refresh')}`);
      assert.equal(h.count('login'), 1);
    } finally {
      await h.mock.close();
    }
  });

  test('a refresh that fails while the session is no longer usable falls back to a login (as before)', T, async () => {
    const h = await setup().start();
    const { c, ck, mock } = h;
    try {
      await c.callStatus(SERIAL);
      ck.add(59.5 * MIN); // 30 s left
      mock.queueRefresh({ status: 503, body: '' });
      assert.equal((await c.callStatus(SERIAL)).status, 'idle');
      assert.equal(h.count('refresh'), 1);
      assert.equal(h.count('login'), 2);
    } finally {
      await h.mock.close();
    }
  });
});

describe('rate limits (429)', () => {
  test('meta 429 on refresh and on login: the session is kept, never latched, a client-wide cool-down without any request; open() with a usable session still unlocks', T, async () => {
    const h = await setup().start();
    const { c, ck, mock } = h;
    try {
      await c.callStatus(SERIAL);
      const sid0 = c._st.sessionId;
      ck.add(55 * MIN);
      mock.queueRefresh({ status: 429, body: { meta: { code: 429, message: 'too many' } } });
      const s0 = h.count('status');
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'RATE');
      assert.equal(h.count('status'), s0, 'the cool-down starts with the refresh 429: no status request');
      assert.equal(c._st.sessionId, sid0, 'a 429 never drops the session');
      assert.equal(h.count('login'), 1, 'no login during the rate limit');
      const n = mock.requests.length;
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'RATE' && e.retryAfterMs > 0);
      assert.equal(mock.requests.length, n, 'nothing is sent during the cool-down');
      const r = await c.open(h.budget());
      assert.equal(r.ok, true, 'open() with a usable session sends its unlock');
      assert.equal(h.count('unlock'), 1);
      assert.equal(h.count('refresh'), 1);

      // the session expires; the refresh token is refused and the login is rate-limited (meta 429)
      ck.add(6 * MIN);
      mock.queueRefresh(1001);
      mock.queueLogin(429);
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'RATE' && !/zablok|hasło/.test(e.message));
      assert.equal(c.authState().latched, false, 'a rate limit on login is never a credential failure');
      assert.equal(c.state().hikconnect.status === 'latched', false);
      const m = mock.requests.length;
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'RATE');
      await assert.rejects(c.open(h.budget()), (e) => e.code === 'RATE', 'no usable session: open() waits for the cool-down too');
      assert.equal(mock.requests.length, m, 'no login, refresh or status request during the cool-down');
      ck.add(11 * MIN);
      assert.equal((await c.callStatus(SERIAL)).status, 'idle', 'after the cool-down the poll logs in again');
      assert.equal((await c.open(h.budget())).ok, true);
    } finally {
      await h.mock.close();
    }
  });

  test('HTTP 429 with an empty body, or a 4xx without a meta code, on refresh keeps a session that is still usable (no extra login)', T, async () => {
    const h = await setup().start();
    const { c, ck, mock } = h;
    try {
      await c.callStatus(SERIAL);
      const sid0 = c._st.sessionId;
      ck.add(51 * MIN); // 9 min left
      mock.queueRefresh({ status: 429, body: '', headers: { 'Retry-After': '90' } });
      assert.equal((await c.callStatus(SERIAL).catch((e) => e.code)), 'RATE', 'the refresh 429 starts the cool-down before the status request');
      assert.equal(c._st.sessionId, sid0);
      ck.add(91000);
      mock.queueRefresh({ status: 400, body: { error: 'bad request' } });
      assert.equal((await c.callStatus(SERIAL)).status, 'idle');
      assert.equal(c._st.sessionId, sid0, 'a 4xx without a meta code is a cloud failure, not a rejected token');
      assert.equal(h.count('login'), 1);
      assert.equal(c.authState().latched, false);
    } finally {
      await h.mock.close();
    }
  });

  test('a 429 on the call status starts the client-wide cool-down (Retry-After): nothing is sent until it ends', T, async () => {
    const h = await setup().start();
    const { c, ck, mock } = h;
    try {
      await c.callStatus(SERIAL);
      mock.queueStatus({ status: 429, body: '', headers: { 'Retry-After': '120' } });
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'RATE' && e.retryAfterMs === 120000);
      const n = mock.requests.length;
      ck.add(60000);
      await assert.rejects(c.callStatus(SERIAL), (e) => e.code === 'RATE' && e.retryAfterMs <= 60000);
      assert.equal(mock.requests.length, n);
      assert.equal((await c.open(h.budget())).ok, true, 'the door still opens with the valid session');
      ck.add(61000);
      assert.equal((await c.callStatus(SERIAL)).status, 'idle');
    } finally {
      await h.mock.close();
    }
  });
});
