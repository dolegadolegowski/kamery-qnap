// Hikvision door station client (ISAPI over HTTP Digest) and the callStatus ring poller.
// Contract: DESIGN.md §5.2.
//
//   new Hikvision({ host, port, https, username, password, timeoutMs }, { log })
//     deviceInfo()        -> { model, firmwareVersion, firmwareReleasedDate, serialNumber }
//     openDoor(doorNo)    -> { ok:true, statusCode, statusString, subStatusCode }   (throws code DEVICE)
//     callStatus(endpoint)-> 'idle' | 'ring' | 'oncall' | …  (lowercased)
//     doorCapabilities()  -> { doorMin, doorMax, cmds: [...] }
//
//   new HikvisionRingPoller({ hik, endpoint, intervalMs, backoffMs? }, { log })  (EventEmitter)
//     start(), stop(), resume() (also lifts the client's auth latch), state()
//     events: 'ring' {source:'hikvision-callstatus', status, at}, 'state' (state object)
//
// Error codes: CONFIG, AUTH, NO_CHALLENGE, TIMEOUT, NET, ABORTED (from digest.js), DEVICE, HTTP,
// PARSE, AUTH_LOCKED.
// The ISAPI door endpoint is XML only and reports application errors under HTTP 200 inside
// <ResponseStatus>, so the body is always parsed. A ResponseStatus whose subStatusCode says the
// credentials are bad or the user is locked is reported as AUTH, so the poller stops.
//
// Auth latch (protects the intercom account against the illegal-login lock): the first AUTH or
// NO_CHALLENGE on ANY call of a Hikvision instance latches it. From then on every call throws
// AUTH_LOCKED at once, without touching the network, until resetAuthLock() (the poller's resume())
// or a hub restart. integrations/index.js shares one instance between the door and the poller, so a
// wrong password costs at most one failed login in total.

import { EventEmitter } from 'node:events';
import { digestRequest, makeError, safeLog } from './digest.js';

export const DOOR_OPEN_BODY = '<RemoteControlDoor><cmd>open</cmd></RemoteControlDoor>';
export const HIK_AUTH_FAILED_MSG =
  'Błędne hasło lub zablokowane konto domofonu – sprawdź konfigurację';
export const HIK_AUTH_LOCKED_MSG = 'Logowanie do domofonu zablokowane – popraw hasło i zrestartuj hub';
const LATCH_CODES = new Set(['AUTH', 'NO_CHALLENGE']);
export const POLL_BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10000, 30000]);

const AUTH_SUBSTATUS = /badauthori[sz]ation|userlock|locked|unauthori[sz]ed|loginlock/i;

function decodeXml(s) {
  return String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&')
    .trim();
}

/** Text content of the first <tag>…</tag> (namespace prefixes allowed), or null. */
export function xmlTag(xml, tag) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}\\s*>`, 'i');
  const m = re.exec(String(xml || ''));
  return m ? decodeXml(m[1]) : null;
}

/** Attributes of the first <tag …> element as an object, or null. */
export function xmlAttrs(xml, tag) {
  const re = new RegExp(`<(?:[\\w.-]+:)?${tag}(\\s[^>]*?)?\\s*/?>`, 'i');
  const m = re.exec(String(xml || ''));
  if (!m) return null;
  const out = {};
  const attrRe = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let a;
  while ((a = attrRe.exec(m[1] || ''))) out[a[1]] = decodeXml(a[3] ?? a[4] ?? '');
  return out;
}

/**
 * Parse an ISAPI ResponseStatus from XML or JSON (top level or wrapped in ResponseStatus).
 * Returns { statusCode:number|null, statusString, subStatusCode, errorCode, errorMsg } or null.
 */
export function parseResponseStatus(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  if (s.startsWith('{')) {
    let j;
    try {
      j = JSON.parse(s);
    } catch {
      return null;
    }
    const r = j && typeof j.ResponseStatus === 'object' && j.ResponseStatus ? j.ResponseStatus : j;
    if (!r || typeof r !== 'object') return null;
    if (r.statusCode === undefined && r.statusString === undefined && r.subStatusCode === undefined) {
      return null;
    }
    return {
      statusCode: r.statusCode === undefined || r.statusCode === null ? null : Number(r.statusCode),
      statusString: r.statusString ?? null,
      subStatusCode: r.subStatusCode ?? null,
      errorCode: r.errorCode ?? null,
      errorMsg: r.errorMsg ?? null,
    };
  }
  if (!/<(?:[\w.-]+:)?ResponseStatus[\s>]/i.test(s)) return null;
  const code = xmlTag(s, 'statusCode');
  return {
    statusCode: code === null || code === '' ? null : Number(code),
    statusString: xmlTag(s, 'statusString'),
    subStatusCode: xmlTag(s, 'subStatusCode'),
    errorCode: xmlTag(s, 'errorCode'),
    errorMsg: xmlTag(s, 'errorMsg'),
  };
}

function isOkStatus(rs) {
  return rs.statusCode === 1 || /^ok$/i.test(String(rs.statusString || ''));
}

export class Hikvision {
  constructor(opts = {}, { log } = {}) {
    this.opts = {
      host: opts.host || '',
      port: opts.port || (opts.https ? 443 : 80),
      https: !!opts.https,
      username: opts.username || '',
      password: opts.password ?? '',
      timeoutMs: opts.timeoutMs || 4000,
    };
    this.log = safeLog(log);
    this._authLock = null; // { code, at, message } after the first AUTH / NO_CHALLENGE
  }

  /** null, or { code, at, message } of the failure that latched this client. */
  get authLock() {
    return this._authLock ? { ...this._authLock } : null;
  }

  /** Lets the next call log in again (explicit user action only). */
  resetAuthLock() {
    if (this._authLock) this.log.info('Hikvision: blokada logowania zdjęta – następne żądanie zaloguje się ponownie');
    this._authLock = null;
  }

  _latch(err) {
    if (!err || !LATCH_CODES.has(err.code) || this._authLock) return;
    this._authLock = { code: err.code, at: Date.now(), message: err.message };
    this.log.error(`Hikvision: ${err.message} – wstrzymuję wszystkie żądania do domofonu (ochrona przed blokadą konta)`);
  }

  get baseUrl() {
    const h = String(this.opts.host);
    const host = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
    return `${this.opts.https ? 'https' : 'http'}://${host}:${this.opts.port}`;
  }

  async _request(method, path, { body, headers, signal, deadline, actuate = false } = {}) {
    if (!this.opts.host) throw makeError('CONFIG', 'Brak adresu domofonu (hikvision.host)');
    if (this._authLock) {
      throw makeError('AUTH_LOCKED', HIK_AUTH_LOCKED_MSG, { cause: this._authLock.code });
    }
    let res;
    try {
      res = await digestRequest({
        method,
        url: this.baseUrl + path,
        username: this.opts.username,
        password: this.opts.password,
        headers,
        body,
        timeoutMs: this.opts.timeoutMs,
        signal,
        deadline,
        actuate,
      });
    } catch (err) {
      this._latch(err);
      throw err;
    }
    return { status: res.status, headers: res.headers, text: res.body.toString('utf8') };
  }

  _authLike(rs, status) {
    if (rs && AUTH_SUBSTATUS.test(String(rs.subStatusCode || ''))) {
      const err = makeError('AUTH', `Domofon odrzucił logowanie (${rs.subStatusCode})`, {
        status,
        subStatusCode: rs.subStatusCode,
      });
      this._latch(err);
      throw err;
    }
  }

  _failure(r, what) {
    const rs = parseResponseStatus(r.text);
    this._authLike(rs, r.status);
    if (rs) {
      return makeError(
        'DEVICE',
        `${what}: ${rs.statusString || rs.subStatusCode || 'błąd'}${rs.subStatusCode && rs.statusString ? ` (${rs.subStatusCode})` : ''}`,
        { status: r.status, statusCode: rs.statusCode, statusString: rs.statusString, subStatusCode: rs.subStatusCode },
      );
    }
    return makeError('HTTP', `${what}: HTTP ${r.status}`, { status: r.status });
  }

  async deviceInfo() {
    const r = await this._request('GET', '/ISAPI/System/deviceInfo');
    if (r.status >= 400) throw this._failure(r, 'Domofon: odczyt informacji o urządzeniu nieudany');
    const info = {
      model: xmlTag(r.text, 'model'),
      firmwareVersion: xmlTag(r.text, 'firmwareVersion'),
      firmwareReleasedDate: xmlTag(r.text, 'firmwareReleasedDate'),
      serialNumber: xmlTag(r.text, 'serialNumber'),
    };
    if (!info.model && !info.firmwareVersion) {
      const rs = parseResponseStatus(r.text);
      this._authLike(rs, r.status);
      throw makeError('PARSE', 'Domofon: nieoczekiwana odpowiedź na deviceInfo', { status: r.status });
    }
    return info;
  }

  /** opts: optional command budget { signal, deadline } (see digest.js budgetTimeout). */
  async openDoor(doorNo = 1, { signal, deadline } = {}) {
    const n = Number(doorNo);
    if (!Number.isInteger(n) || n < 1 || n > 99) {
      throw makeError('CONFIG', `Nieprawidłowy numer drzwi: ${doorNo}`);
    }
    const r = await this._request('PUT', `/ISAPI/AccessControl/RemoteControl/door/${n}`, {
      body: DOOR_OPEN_BODY,
      headers: { 'Content-Type': 'application/xml' },
      signal,
      deadline,
      actuate: true,
    });
    const rs = parseResponseStatus(r.text);
    this._authLike(rs, r.status);
    if (rs) {
      if (isOkStatus(rs) && r.status < 400) {
        return {
          ok: true,
          statusCode: rs.statusCode,
          statusString: rs.statusString,
          subStatusCode: rs.subStatusCode,
        };
      }
      throw makeError(
        'DEVICE',
        `Domofon odrzucił otwarcie: ${rs.statusString || rs.subStatusCode || `HTTP ${r.status}`}${rs.subStatusCode && rs.statusString ? ` (${rs.subStatusCode})` : ''}`,
        { status: r.status, statusCode: rs.statusCode, statusString: rs.statusString, subStatusCode: rs.subStatusCode },
      );
    }
    if (r.status >= 200 && r.status < 300) {
      // No ResponseStatus at all but a 2xx: nothing indicates an error.
      this.log.warn(`Hikvision: odpowiedź na otwarcie drzwi bez ResponseStatus (HTTP ${r.status})`);
      return { ok: true, statusCode: null, statusString: null, subStatusCode: null };
    }
    throw makeError('DEVICE', `Domofon odrzucił otwarcie (HTTP ${r.status})`, { status: r.status });
  }

  async callStatus(endpoint = 'callStatus') {
    let ep;
    if (endpoint === 'callStatus' || endpoint === undefined || endpoint === null) ep = 'callStatus';
    else if (endpoint === 'callerInfo') ep = 'callerInfo';
    else throw makeError('CONFIG', `Nieznany endpoint dzwonka: ${endpoint}`);
    const r = await this._request('GET', `/ISAPI/VideoIntercom/${ep}?format=json`);
    let json = null;
    try {
      json = JSON.parse(r.text);
    } catch {
      json = null;
    }
    const root = json ? (ep === 'callStatus' ? json.CallStatus : json.CallerInfo) : null;
    if (r.status < 400 && root && typeof root.status === 'string') return root.status.toLowerCase();
    const rs = parseResponseStatus(r.text);
    this._authLike(rs, r.status);
    if (rs && !isOkStatus(rs)) throw this._failure(r, `Domofon: ${ep} nieudane`);
    if (r.status >= 400) throw makeError('HTTP', `Domofon: ${ep} HTTP ${r.status}`, { status: r.status });
    throw makeError('PARSE', `Domofon: nieoczekiwana odpowiedź ${ep}`, { status: r.status });
  }

  async doorCapabilities() {
    const r = await this._request('GET', '/ISAPI/AccessControl/RemoteControl/door/capabilities');
    if (r.status >= 400) throw this._failure(r, 'Domofon: odczyt możliwości drzwi nieudany');
    const door = xmlAttrs(r.text, 'doorNo');
    const cmd = xmlAttrs(r.text, 'cmd');
    if (!door && !cmd) {
      const rs = parseResponseStatus(r.text);
      this._authLike(rs, r.status);
      throw makeError('PARSE', 'Domofon: nieoczekiwana odpowiedź door/capabilities', { status: r.status });
    }
    const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
    return {
      doorMin: door ? num(door.min) : null,
      doorMax: door ? num(door.max) : null,
      cmds: cmd && cmd.opt ? cmd.opt.split(',').map((x) => x.trim()).filter(Boolean) : [],
    };
  }
}

/**
 * Polls callStatus/callerInfo. The next poll is scheduled `intervalMs` after the previous one
 * finishes, so polls never overlap. AUTH/NO_CHALLENGE stops polling until resume().
 */
export class HikvisionRingPoller extends EventEmitter {
  constructor({ hik, endpoint = 'callStatus', intervalMs = 1000, backoffMs = POLL_BACKOFF_MS } = {}, { log } = {}) {
    super();
    this.hik = hik;
    this.endpoint = endpoint || 'callStatus';
    this.intervalMs = Math.max(10, Number(intervalMs) || 1000);
    this.backoffMs = Array.isArray(backoffMs) && backoffMs.length ? backoffMs.slice() : POLL_BACKOFF_MS.slice();
    this.log = safeLog(log);
    this._state = 'stopped';
    this._active = false;
    this._authFailed = false;
    this._gen = 0;
    this._timer = null;
    this._inflight = null;
    this._prev = null;
    this._lastStatus = null;
    this._lastOkAt = null;
    this._error = null;
    this._backoffIdx = 0;
  }

  get type() {
    return 'hikvision-callstatus';
  }

  state() {
    return {
      type: 'hikvision-callstatus',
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
      this.log.error(`Hikvision poller: błąd obsługi zdarzenia ${ev}: ${err && err.message}`);
    }
  }

  start() {
    if (this._active) return;
    if (this._authFailed) {
      this.log.warn('Hikvision poller: zatrzymany po błędzie logowania – wymagane resume()');
      return;
    }
    if (!this.hik || typeof this.hik.callStatus !== 'function') {
      this._error = 'Brak klienta domofonu';
      this._setState('error');
      return;
    }
    this._active = true;
    this._prev = null; // a ring on the first poll after start also counts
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
    if (!this._authFailed) this._setState('stopped');
  }

  resume() {
    if (this.hik && typeof this.hik.resetAuthLock === 'function') this.hik.resetAuthLock();
    this._authFailed = false;
    this._error = null;
    this._backoffIdx = 0;
    this.stop();
    this.start();
  }

  _schedule(gen, delay) {
    if (gen !== this._gen || !this._active) return;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._tick(gen), delay);
  }

  async _tick(gen) {
    this._timer = null;
    if (gen !== this._gen || !this._active) return;
    let release;
    this._inflight = new Promise((r) => {
      release = r;
    });
    try {
      const status = await this.hik.callStatus(this.endpoint);
      if (gen !== this._gen || !this._active) return;
      const prev = this._prev;
      this._prev = status;
      this._lastStatus = status;
      this._lastOkAt = Date.now();
      this._error = null;
      this._backoffIdx = 0;
      this._setState('running');
      if (status === 'ring' && prev !== 'ring') {
        this.log.info('Hikvision: dzwonek (callStatus=ring)');
        this._emitSafe('ring', { source: 'hikvision-callstatus', status, at: Date.now() });
      }
      this._schedule(gen, this.intervalMs);
    } catch (err) {
      if (gen !== this._gen || !this._active) return;
      if (err && (err.code === 'AUTH' || err.code === 'NO_CHALLENGE' || err.code === 'AUTH_LOCKED')) {
        this._authFailed = true;
        this._active = false;
        this._gen++;
        this._error = HIK_AUTH_FAILED_MSG;
        this.log.error(`Hikvision poller zatrzymany: ${err.message}`);
        this._setState('auth-failed');
        this._emitSafe('auth-failed', { code: err.code, message: err.message });
        return;
      }
      const delay = this.backoffMs[Math.min(this._backoffIdx, this.backoffMs.length - 1)];
      this._backoffIdx++;
      this._error = (err && err.message) || String(err);
      this.log.warn(`Hikvision poller: ${this._error} – ponowienie za ${delay} ms`);
      this._setState('error', true); // one 'state' event per failed poll
      this._schedule(gen, delay);
    } finally {
      release();
      this._inflight = null;
    }
  }
}
