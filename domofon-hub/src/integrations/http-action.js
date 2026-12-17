// Generic configurable HTTP actions, an HTTP-driven gate and an HTTP-driven door.
// Contract: DESIGN.md §5.4.
//
//   runHttpAction({ method, url, headers, body, timeoutMs, expectStatus, auth?, username?, password? }, budget?)
//     -> { status, body:string }; a status outside expectStatus (default 2xx) throws code HTTP.
//     budget: optional { signal, deadline, actuate } command budget (digest.js budgetTimeout); the
//     door/gate classes pass the controller's budget with actuate:true.
//     expectStatus: number | "2xx"-style string | array of those.
//     body: string, Buffer or object (an object is sent as JSON).
//     auth: 'digest' uses HTTP Digest with username/password; otherwise username/password (or
//     user:pass@ in the url) are sent as Basic auth.
//
//   new HttpGate({ open, close, toggle }, { log })   each value is an HttpAction config
//     open(), close(), toggle()  -> { ok:true, action, status }
//     toggle() without a `toggle` action alternates open/close (starting with open).
//     getState() -> 'unknown'; describe() -> []; state() -> { type:'http', accessory:null, resolved, error }
//
//   new HttpDoor({ ...action }, { log })
//     open() -> { ok:true, ms, status }; state() -> { type:'http', error }
//
// Error codes: CONFIG, HTTP, TIMEOUT, NET (and digest codes for auth:'digest').

import { httpRequest, digestRequest, makeError, safeLog, redactUrl } from './digest.js';

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers || {}).some((k) => k.toLowerCase() === lower);
}

export function statusMatches(status, expect) {
  if (expect === undefined || expect === null || (Array.isArray(expect) && expect.length === 0)) {
    return status >= 200 && status < 300;
  }
  const list = Array.isArray(expect) ? expect : [expect];
  return list.some((e) => {
    if (typeof e === 'number') return e === status;
    const s = String(e).trim();
    const m = /^([1-5])xx$/i.exec(s);
    if (m) return Math.floor(status / 100) === Number(m[1]);
    return Number(s) === status;
  });
}

export async function runHttpAction(action = {}, { signal, deadline, actuate = false } = {}) {
  const {
    method = 'GET',
    url,
    headers = {},
    body,
    timeoutMs = 5000,
    expectStatus,
    auth,
    username,
    password,
  } = action || {};
  if (!url) throw makeError('CONFIG', 'Brak adresu URL akcji HTTP');
  const m = String(method || 'GET').toUpperCase();
  const hdrs = { ...(headers || {}) };
  let payload = body;
  if (payload !== undefined && payload !== null && typeof payload === 'object' && !Buffer.isBuffer(payload)) {
    payload = JSON.stringify(payload);
    if (!hasHeader(hdrs, 'content-type')) hdrs['Content-Type'] = 'application/json';
  }
  if ((m === 'GET' || m === 'HEAD') && (payload === '' || payload === undefined)) payload = null;
  let res;
  if (auth === 'digest') {
    res = await digestRequest({ method: m, url, username, password, headers: hdrs, body: payload, timeoutMs, signal, deadline, actuate });
  } else {
    if (username && !hasHeader(hdrs, 'authorization')) {
      hdrs.Authorization = 'Basic ' + Buffer.from(`${username}:${password ?? ''}`).toString('base64');
    }
    res = await httpRequest({ method: m, url, headers: hdrs, body: payload, timeoutMs, signal, deadline, actuate });
  }
  const text = res.body.toString('utf8');
  if (!statusMatches(res.status, expectStatus)) {
    throw makeError('HTTP', `Serwer ${safeHost(url)} odpowiedział HTTP ${res.status}`, {
      status: res.status,
      body: text.slice(0, 500),
    });
  }
  return { status: res.status, body: text };
}

function safeHost(url) {
  try {
    return new URL(String(url)).host;
  } catch {
    return redactUrl(url);
  }
}

export class HttpGate {
  constructor({ open, close, toggle } = {}, { log } = {}) {
    this.actions = { open: open || null, close: close || null, toggle: toggle || null };
    this.log = safeLog(log);
    this._lastSent = null;
    this._error = null;
  }

  get type() {
    return 'http';
  }

  async _run(name, opts = {}) {
    const action = this.actions[name];
    if (!action || !action.url) {
      const err = makeError('CONFIG', `Brak skonfigurowanej akcji HTTP „${name}” dla bramy`);
      this._error = err.message;
      throw err;
    }
    try {
      const r = await runHttpAction(action, { ...opts, actuate: true });
      this._error = null;
      return r;
    } catch (err) {
      this._error = err.message;
      this.log.warn(`Brama (HTTP ${name}): ${err.message}`);
      throw err;
    }
  }

  async open(opts = {}) {
    const r = await this._run('open', opts);
    this._lastSent = 'open';
    return { ok: true, action: 'open', status: r.status };
  }

  async close(opts = {}) {
    const r = await this._run('close', opts);
    this._lastSent = 'close';
    return { ok: true, action: 'close', status: r.status };
  }

  async toggle(opts = {}) {
    if (this.actions.toggle && this.actions.toggle.url) {
      const r = await this._run('toggle', opts);
      return { ok: true, action: 'toggle', status: r.status };
    }
    return this._lastSent === 'open' ? this.close(opts) : this.open(opts);
  }

  async getState() {
    return 'unknown';
  }

  async describe() {
    return [];
  }

  state() {
    return { type: 'http', accessory: null, resolved: true, error: this._error };
  }
}

export class HttpDoor {
  constructor(action = {}, { log } = {}) {
    this.action = action || {};
    this.log = safeLog(log);
    this._error = null;
  }

  get type() {
    return 'http';
  }

  async open(opts = {}) {
    const t0 = Date.now();
    try {
      const r = await runHttpAction(this.action, { ...opts, actuate: true });
      this._error = null;
      return { ok: true, ms: Date.now() - t0, status: r.status };
    } catch (err) {
      this._error = err.message;
      this.log.warn(`Furtka (HTTP): ${err.message}`);
      throw err;
    }
  }

  state() {
    return { type: 'http', error: this._error };
  }
}
