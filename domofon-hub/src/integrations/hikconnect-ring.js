// Ring source "hikconnect-callstatus": turns the Hik-Connect cloud call status of the door station
// into a ring (for installations without local ISAPI access to the intercom). Contract: DESIGN.md §5.8.
//
//   new HikConnectRingPoller({ client, serial?, intervalMs?, timeoutMs?, backoffMs?, latchWatchMs?,
//                              discoverDelayMs?, discoverEveryMs?, warnRepeatMs?, ownsClient? }, { log })
//     start(), stop(), resume(), state()   (EventEmitter, like HikvisionRingPoller)
//     events: 'ring' {source:'hikconnect-callstatus', status:'ring', raw, at}, 'state' (state object)
//     state() -> { type:'hikconnect-callstatus', state:'stopped'|'connecting'|'running'|'error'|'auth-failed',
//                  lastStatus:'idle'|'ring'|'onCall'|'unknown'|null, lastOkAt, error }
//
// `client` is the door's HikConnectClient (one session, one state file, one latch; integrations/index.js
// shares it): a valid session is reused, a session near its end is refreshed by the client (a failed
// refresh is retried after 30 s, 1, 2, 5 min, not on every poll), and while the client is latched
// (rejected login) or rate-limited nothing is sent at all. A poll logs in only when the session must
// be renewed, on the client's BACKGROUND back-off (30 s, 1, 2 min without network, up to 10 min when
// the cloud answered with an error): it never moves the back-off that open() honours, so the first
// "Otwórz furtkę" after an outage always gets its own login attempt.
//
// Polling: client.callStatus(serial) every intervalMs (default 2000 ms), the next poll scheduled
// after the previous one finished (never overlapping). A 'ring' is emitted on every transition INTO
// ringing (callStatus 2) from idle / call / unknown, and a ringing on the first poll after start()
// counts too (same rule as HikvisionRingPoller). An error keeps the last status, so ring -> error ->
// ring is one ring.
//
// Serial: `serial` (ring.sources[i].serial), else the device of door.hikconnect.lock, else the first
// lock the client has cached (the door's startup check lists them). Without any, the poller waits
// (state 'connecting'); after discoverDelayMs it runs one client.check() itself (at most every
// discoverEveryMs: session + device list, never a login while latched or backing off) and reports
// HC_RING_NO_SERIAL_MSG when that did not help.
//
// Errors: AUTH / AUTH_LOCKED (the client is latched) -> state 'auth-failed', no request at all; a
// local watch (latchWatchMs, no network) resumes polling once the latch is gone AND a valid session
// exists again (someone ran `node src/cli.js hikconnect --force` or the admin check) – the poller never
// makes the first login after a latch itself. SESSION (401) -> the client dropped the session once,
// the next poll renews it; RATE (429) -> at least 60 s (or Retry-After); BACKOFF -> no request until
// the client's background back-off ends (re-checked locally at most every 60 s); OFFLINE / NET / TIMEOUT / HTTP /
// PARSE / DEVICE -> back-off 2, 5, 10, 30, 60 s. CONFIG -> stops (configuration error).
//
// Logging: INFO when polling works (first success, recovery), INFO on every ring, WARN when an error
// starts or changes, the same error again at most every warnRepeatMs (with the number of failed polls
// in between) – never one line per failed poll. No line, error or state() ever contains the request
// URL, the sessionId or the device serial (state() is view scope).

import { EventEmitter } from 'node:events';
import { safeLog, makeError } from './digest.js';
import { redact } from '../log.js';

export const HC_RING_TYPE = 'hikconnect-callstatus';
export const HC_RING_INTERVAL_MS = 2000;
export const HC_RING_TIMEOUT_MS = 5000;
export const HC_RING_BACKOFF_MS = Object.freeze([2000, 5000, 10000, 30000, 60000]);
export const HC_RING_RATE_MIN_MS = 60000;
export const HC_RING_LOCAL_MAX_MS = 60000; // longest wait for something that costs no request
export const HC_RING_LATCH_WATCH_MS = 10000;
export const HC_RING_DISCOVER_DELAY_MS = 8000; // the door's own startup check runs after 3 s
export const HC_RING_DISCOVER_EVERY_MS = 10 * 60 * 1000;
export const HC_RING_WARN_REPEAT_MS = 10 * 60 * 1000;
export const HC_RING_NO_SERIAL_MSG =
  'Nie wiadomo, który domofon odpytywać w Hik-Connect – wybierz zamek (door.hikconnect.lock, np. AB1234567/1/0) albo podaj numer seryjny w źródle dzwonka (ring.sources[].serial)';
export const HC_RING_WAIT_LOGIN_MSG =
  'Hik-Connect: blokada logowania zdjęta – odczyt stanu dzwonka ruszy po udanym logowaniu (node src/cli.js hikconnect --force albo „Sprawdź połączenie” w Portalu)';
const NO_CLIENT_MSG = 'Brak klienta Hik-Connect (door.hikconnect)';

function fmtDelay(ms) {
  return ms < 120000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60000)} min`;
}

const posInt = (v, def, min = 1) => (Number.isFinite(v) && v >= min ? Math.round(v) : def);

export class HikConnectRingPoller extends EventEmitter {
  constructor(opts = {}, { log } = {}) {
    super();
    this.client = opts.client || null;
    this.serial = typeof opts.serial === 'string' && opts.serial.trim() ? opts.serial.trim() : null;
    this.intervalMs = posInt(opts.intervalMs, HC_RING_INTERVAL_MS, 10);
    this.timeoutMs = posInt(opts.timeoutMs, HC_RING_TIMEOUT_MS, 10);
    this.backoffMs = Array.isArray(opts.backoffMs) && opts.backoffMs.length ? opts.backoffMs.slice() : HC_RING_BACKOFF_MS.slice();
    this.rateMinMs = posInt(opts.rateMinMs, HC_RING_RATE_MIN_MS, 0);
    this.localMaxMs = posInt(opts.localMaxMs, HC_RING_LOCAL_MAX_MS, 10);
    this.latchWatchMs = posInt(opts.latchWatchMs, HC_RING_LATCH_WATCH_MS, 10);
    this.discoverDelayMs = posInt(opts.discoverDelayMs, HC_RING_DISCOVER_DELAY_MS, 0);
    this.discoverEveryMs = posInt(opts.discoverEveryMs, HC_RING_DISCOVER_EVERY_MS, 10);
    this.warnRepeatMs = posInt(opts.warnRepeatMs, HC_RING_WARN_REPEAT_MS, 0);
    this.ownsClient = opts.ownsClient === true;
    this.log = safeLog(log);
    this._state = 'stopped';
    this._active = false;
    this._authFailed = false;
    this._gen = 0;
    this._timer = null;
    this._inflight = null;
    this._ac = null;
    this._prev = null;
    this._lastStatus = null;
    this._lastOkAt = null;
    this._error = null;
    this._backoffIdx = 0;
    this._startedAt = 0;
    this._discoverAt = null;
    this._discovered = false;
    this._okLogged = false; // "works" logged since the start or the last warning
    this._warnMsg = null;
    this._warnAt = 0;
    this._suppressed = 0;
  }

  get type() {
    return HC_RING_TYPE;
  }

  state() {
    return {
      type: HC_RING_TYPE,
      state: this._state,
      lastStatus: this._lastStatus,
      lastOkAt: this._lastOkAt,
      error: this._error,
    };
  }

  _setState(s, always = false) {
    if (this._state === s && !always) return;
    this._state = s;
    this._emitSafe('state', this.state());
  }

  _emitSafe(ev, payload) {
    try {
      this.emit(ev, payload);
    } catch (err) {
      this.log.error(`Hik-Connect (dzwonek): błąd obsługi zdarzenia ${ev}: ${redact(String(err && err.message))}`);
    }
  }

  start() {
    if (this._active) return;
    if (this._authFailed) {
      this.log.warn('Hik-Connect (dzwonek): zatrzymany po odrzuconym logowaniu – wymagane resume()');
      return;
    }
    if (!this.client || typeof this.client.callStatus !== 'function') {
      this._error = NO_CLIENT_MSG;
      this._setState('error');
      return;
    }
    this._active = true;
    this._prev = null; // a ring on the first poll after start also counts
    this._startedAt = Date.now();
    const gen = ++this._gen;
    this._setState('running');
    const go = () => {
      if (gen === this._gen && this._active) this._tick(gen);
    };
    if (this._inflight) this._inflight.then(go, go);
    else go();
  }

  stop() {
    this._active = false;
    this._gen++;
    clearTimeout(this._timer);
    this._timer = null;
    if (this._ac) this._ac.abort();
    if (this.ownsClient && this.client && typeof this.client.abort === 'function') this.client.abort();
    if (!this._authFailed) this._setState('stopped');
  }

  /** Lets polling start again after 'auth-failed' (the latch itself is the client's). */
  resume() {
    this._authFailed = false;
    this._error = null;
    this._backoffIdx = 0;
    this.stop();
    this.start();
  }

  _schedule(gen, delay, fn = (g) => this._tick(g)) {
    if (gen !== this._gen || !this._active) return;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => fn(gen), delay);
  }

  _serial() {
    if (this.serial) return this.serial;
    try {
      return typeof this.client.ringSerial === 'function' ? this.client.ringSerial() : null;
    } catch {
      return null;
    }
  }

  _authState() {
    try {
      return typeof this.client.authState === 'function' ? this.client.authState() : null;
    } catch {
      return null;
    }
  }

  async _tick(gen) {
    this._timer = null;
    if (gen !== this._gen || !this._active) return;
    let release;
    this._inflight = new Promise((r) => {
      release = r;
    });
    const ac = new AbortController();
    this._ac = ac;
    try {
      const auth = this._authState();
      if (auth && !auth.configured) throw makeError('CONFIG', auth.problem || NO_CLIENT_MSG);
      if (auth && auth.latched) throw makeError('AUTH_LOCKED', auth.latchMessage);
      let serial = this._serial();
      if (!serial) {
        const now = Date.now();
        const due = now - this._startedAt >= this.discoverDelayMs && (this._discoverAt === null || now - this._discoverAt >= this.discoverEveryMs);
        if (due && typeof this.client.check === 'function') {
          this._discoverAt = now;
          await this.client.check({ background: true }); // never throws; session + device list (cached)
          if (gen !== this._gen || !this._active) return;
          this._discovered = true;
          serial = this._serial();
        }
        if (!serial) {
          const a2 = this._authState();
          if (a2 && a2.latched) throw makeError('AUTH_LOCKED', a2.latchMessage);
          if (!this._discovered) {
            // still waiting for the door's startup check: not an error yet
            this._setState('connecting');
            this._schedule(gen, Math.max(this.intervalMs, 500));
            return;
          }
          // why the device list did not help (view-scope text of the client: never a serial)
          let why = null;
          try {
            why = typeof this.client.state === 'function' ? this.client.state().error : null;
          } catch { /* ignore */ }
          throw makeError('NO_SERIAL', why ? `${HC_RING_NO_SERIAL_MSG} (${why})` : HC_RING_NO_SERIAL_MSG);
        }
      }
      const r = await this.client.callStatus(serial, { budget: { signal: ac.signal, deadline: Date.now() + this.timeoutMs } });
      if (gen !== this._gen || !this._active) return;
      const prev = this._prev;
      this._prev = r.status;
      this._lastStatus = r.status;
      this._lastOkAt = Date.now();
      this._error = null;
      this._backoffIdx = 0;
      this._setState('running');
      if (!this._okLogged) {
        this._okLogged = true;
        this.log.info(`Hik-Connect: odczyt stanu dzwonka działa (stan: ${r.status}, co ${fmtDelay(this.intervalMs)})`);
      }
      if (r.status === 'ring' && prev !== 'ring') {
        this.log.info(`Hik-Connect: dzwonek (callStatus=${r.raw})`);
        this._emitSafe('ring', { source: HC_RING_TYPE, status: 'ring', raw: r.raw, at: Date.now() });
      }
      this._schedule(gen, this.intervalMs);
    } catch (err) {
      if (gen !== this._gen || !this._active) return;
      this._failed(gen, err);
    } finally {
      if (this._ac === ac) this._ac = null;
      release();
      this._inflight = null;
    }
  }

  _failed(gen, err) {
    const code = err && err.code;
    const msg = redact((err && err.message) || String(err));
    if (code === 'AUTH' || code === 'AUTH_LOCKED') {
      const a = this._authState();
      this._authFailed = true;
      this._error = a && a.latchMessage ? redact(a.latchMessage) : msg; // same text as the door's state
      this._warnMsg = msg;
      this._warnAt = Date.now();
      this._okLogged = false;
      this.log.error(`Hik-Connect (dzwonek): odczyt stanu wstrzymany – ${msg}`);
      this._setState('auth-failed');
      this._emitSafe('auth-failed', { code, message: msg });
      this._schedule(gen, this.latchWatchMs, (g) => this._watchLatch(g));
      return;
    }
    if (code === 'CONFIG') {
      this._active = false;
      this._gen++;
      this._error = msg;
      this.log.error(`Hik-Connect (dzwonek): ${msg} – odczyt stanu dzwonka wyłączony`);
      this._setState('error');
      return;
    }
    const step = this.backoffMs[Math.min(this._backoffIdx, this.backoffMs.length - 1)];
    this._backoffIdx++;
    let delay = step;
    if (code === 'SESSION' && err.dropped) delay = this.intervalMs; // renewed on the next poll
    else if (code === 'SESSION') delay = Math.max(step, this.rateMinMs);
    else if (code === 'RATE') delay = Math.min(Math.max(step, this.rateMinMs, Number(err.retryAfterMs) || 0), 10 * 60 * 1000);
    else if (code === 'BACKOFF') delay = Math.min(Math.max(step, Number(err.retryAfterMs) || 0), this.localMaxMs);
    else if (code === 'NO_SERIAL') delay = Math.min(Math.max(step, this.intervalMs), this.localMaxMs);
    this._error = msg;
    this._report(msg, delay);
    this._setState('error', true); // one 'state' event per failed poll (as HikvisionRingPoller)
    this._schedule(gen, delay);
  }

  /** WARN when an error starts or changes; the same one again at most every warnRepeatMs. */
  _report(msg, delay) {
    const now = Date.now();
    if (msg !== this._warnMsg || now - this._warnAt >= this.warnRepeatMs) {
      const extra = this._suppressed ? ` (od poprzedniego wpisu jeszcze ${this._suppressed} nieudanych odczytów)` : '';
      this.log.warn(`Hik-Connect (dzwonek): ${msg}${extra} – ponowienie za ${fmtDelay(delay)}`);
      this._warnMsg = msg;
      this._warnAt = now;
      this._suppressed = 0;
      this._okLogged = false; // the next success is logged once ("works again")
    } else {
      this._suppressed++;
    }
  }

  /** auth-failed: local checks only (no request) until the latch is gone and a session exists. */
  _watchLatch(gen) {
    this._timer = null;
    if (gen !== this._gen || !this._active) return;
    const a = this._authState();
    if (a && !a.latched && a.sessionValid) {
      this.log.info('Hik-Connect (dzwonek): logowanie znów działa – wznawiam odczyt stanu dzwonka');
      this._authFailed = false;
      this._error = null;
      this._backoffIdx = 0;
      this._prev = null;
      this._setState('running');
      this._tick(gen);
      return;
    }
    const msg = a && a.latched ? a.latchMessage : HC_RING_WAIT_LOGIN_MSG;
    if (msg !== this._error) {
      this._error = msg;
      this._emitSafe('state', this.state());
    }
    this._schedule(gen, this.latchWatchMs, (g) => this._watchLatch(g));
  }
}
