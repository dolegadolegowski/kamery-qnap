// Pairing of new client apps (DESIGN.md §12.2).
//
//   const p = new PairingManager({ clients, bus, log, timing })
//   p.request({ name, kind, ip })          -> {ok:true, requestId, code, expiresInSec} | {ok:false, status, error, retryAfterMs?}
//   p.approve({ requestId|code, scopes? }) -> {ok:true, clientId, name, kind, scopes} | {ok:false, status, error}
//     (requestId together with code: the code must match, else 409 code-mismatch)
//   p.reject({ requestId|code })           -> {ok:true} | {ok:false, status, error}
//   p.status(requestId)                    -> {ok:true, body:{state, token?, clientId?}} | {ok:false, status:404, error}
//   p.pending()                            -> [{requestId, name, kind, ip, code, createdAt, expiresAt, ageMs}]
//   p.stop()
//
// Bus events: 'pair-request' {requestId, name, kind, ip, code, at, expiresAt, state:'pending'} and
// 'pair-update' {requestId, state, clientId?, at}; both also emit 'state-changed'. The HTTP layer
// forwards them to admin SSE clients only (event: pair).
//
// The issued token leaves the hub exactly once, in the status response of the approved request; the
// request is deleted right after. The requestId is the only bearer of that token, so it is never logged.

import crypto from 'node:crypto';
import { CLIENT_KINDS, SCOPES } from '../config.js';
import { redact, silentLog } from '../log.js';
import { NAME_STRIP_RE } from './clients.js';

export { NAME_STRIP_RE };

const DEFAULT_TIMING = Object.freeze({
  ttlMs: 300000, // a pending request (and an approved, not yet fetched token) lives 5 min
  ipIntervalMs: 10000, // at most 1 request per 10 s per client IP
  maxPending: 5,
  retainMs: 600000, // rejected / expired requests still answer status for 10 min
  sweepMs: 5000,
});
export const DEFAULT_PAIR_SCOPES = Object.freeze(['view', 'control']);
const REQUEST_ID_RE = /^[0-9a-f]{32}$/;

// six digits, possibly split by spaces, dots, dashes, underscores or slashes ("kod 482 913"): a name
// that looks like a pairing code could trick an admin into typing it (§11 [H] review fix). Model
// numbers with up to 5 digits in a row ("UE50AU7100", "Philips 2021 PUS1234") stay allowed.
const CODE_LIKE_RE = /\d(?:[\s._/-]*\d){5}/u;

/**
 * Trims, strips control and format characters; returns null unless 1–40 characters remain and the
 * name does not contain something that looks like a 6-digit pairing code.
 */
export function cleanPairName(name) {
  if (typeof name !== 'string') return null;
  const s = name.replace(NAME_STRIP_RE, '').trim();
  if (s.length < 1 || s.length > 40) return null;
  if (CODE_LIKE_RE.test(s)) return null;
  return s;
}

/**
 * Loopback peers: on Docker Desktop for Mac every container that reaches the hub through
 * host.docker.internal arrives from 127.0.0.1 too (the Portal bridge, but also any other container
 * and every Mac process), so "one pending request per IP" would let any of them cancel the bridge's
 * request. For these peers a new request never replaces another one (maxPending and the per-IP rate
 * limit still apply).
 */
export function isSharedLoopback(ip) {
  return typeof ip === 'string' && (/^127\./.test(ip) || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === 'localhost');
}

export class PairingManager {
  constructor({ clients, bus = null, log = silentLog, timing = {} } = {}) {
    if (!clients) throw new Error('PairingManager needs a ClientRegistry');
    this.clients = clients;
    this.bus = bus;
    this.log = log;
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this._reqs = new Map(); // requestId -> entry
    this._lastByIp = new Map();
    this._sweepTimer = setInterval(() => this._sweep(), this.timing.sweepMs);
    this._sweepTimer.unref?.();
  }

  stop() {
    clearInterval(this._sweepTimer);
    this._sweepTimer = null;
    for (const e of this._reqs.values()) e.token = null;
    this._reqs.clear();
    this._lastByIp.clear();
  }

  _emit(event, payload) {
    if (!this.bus) return;
    try {
      this.bus.emit(event, payload);
      this.bus.emit('state-changed');
    } catch (err) {
      this.log.error(`zdarzenie ${event}: ${redact(err.message)}`);
    }
  }

  _sweep(now = Date.now()) {
    for (const [id, e] of this._reqs) {
      if (e.state === 'pending' && now >= e.expiresAt) {
        e.state = 'expired';
        e.doneAt = now;
        this.log.info(`prośba o sparowanie „${e.name}” (kod ${e.code}) wygasła`);
        this._emit('pair-update', { requestId: id, state: 'expired', at: now });
      } else if (e.state === 'approved' && now >= e.doneAt + this.timing.ttlMs) {
        // the device never fetched its token: forget it (the client stays and can be revoked)
        e.token = null;
        this._reqs.delete(id);
      } else if ((e.state === 'rejected' || e.state === 'expired') && now >= e.doneAt + this.timing.retainMs) {
        this._reqs.delete(id);
      }
    }
    for (const [ip, at] of this._lastByIp) if (now - at >= this.timing.ipIntervalMs) this._lastByIp.delete(ip);
  }

  _pendingEntries() {
    this._sweep();
    return [...this._reqs.values()].filter((e) => e.state === 'pending');
  }

  _newCode() {
    const used = new Set(this._pendingEntries().map((e) => e.code));
    for (;;) {
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      if (!used.has(code)) return code;
    }
  }

  _find({ requestId, code } = {}) {
    this._sweep();
    if (typeof requestId === 'string' && requestId) return this._reqs.get(requestId.toLowerCase()) || null;
    let c = code;
    if (typeof c === 'number' && Number.isInteger(c) && c >= 0) c = String(c).padStart(6, '0');
    if (typeof c === 'string' && /^\d{6}$/.test(c.trim())) {
      c = c.trim();
      return [...this._reqs.values()].find((e) => e.state === 'pending' && e.code === c) || null;
    }
    return undefined; // neither given
  }

  request({ name, kind, ip = '?' } = {}) {
    const n = cleanPairName(name);
    if (!n) return { ok: false, status: 400, error: 'bad-name' };
    if (!CLIENT_KINDS.includes(kind)) return { ok: false, status: 400, error: 'bad-kind' };
    const now = Date.now();
    this._sweep(now);
    const last = this._lastByIp.get(ip);
    if (last !== undefined && now - last < this.timing.ipIntervalMs) {
      return { ok: false, status: 429, error: 'too-fast', retryAfterMs: this.timing.ipIntervalMs - (now - last) };
    }
    // at most one pending request per IP: a new one replaces the old (one host cannot fill the queue);
    // not for the shared loopback address (see isSharedLoopback)
    for (const old of this._pendingEntries()) {
      if (old.ip !== ip || isSharedLoopback(ip)) continue;
      old.state = 'expired';
      old.doneAt = now;
      this.log.info(`prośba o sparowanie „${old.name}” (kod ${old.code}) zastąpiona nową z tego samego adresu`);
      this._emit('pair-update', { requestId: old.requestId, state: 'expired', at: now });
    }
    const pending = this._pendingEntries();
    if (pending.length >= this.timing.maxPending) {
      const soonest = Math.min(...pending.map((e) => e.expiresAt));
      return { ok: false, status: 429, error: 'too-many-pending', retryAfterMs: Math.max(1000, soonest - now) };
    }
    this._lastByIp.set(ip, now);
    const requestId = crypto.randomBytes(16).toString('hex');
    const code = this._newCode();
    const e = { requestId, name: n, kind, ip, code, createdAt: now, expiresAt: now + this.timing.ttlMs, state: 'pending', doneAt: null, token: null, clientId: null };
    this._reqs.set(requestId, e);
    this.log.info(`prośba o sparowanie: „${n}” (${kind}) z ${ip} – kod ${code}`);
    this._emit('pair-request', { requestId, name: n, kind, ip, code, at: now, expiresAt: e.expiresAt, state: 'pending' });
    return { ok: true, requestId, code, expiresInSec: Math.round(this.timing.ttlMs / 1000) };
  }

  approve({ requestId, code, scopes } = {}) {
    let sc = DEFAULT_PAIR_SCOPES.slice();
    if (scopes !== undefined && scopes !== null) {
      if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every((s) => SCOPES.includes(s))) {
        return { ok: false, status: 400, error: 'bad-scopes' };
      }
      sc = SCOPES.filter((s) => scopes.includes(s));
    }
    const e = this._find({ requestId, code });
    if (e === undefined) return { ok: false, status: 400, error: 'bad-request' };
    if (!e) return { ok: false, status: 404, error: 'not-found' };
    if (e.state !== 'pending') return { ok: false, status: 409, error: 'not-pending', state: e.state };
    // requestId + code (the status page): the code typed by the admin from the device's screen must match
    if (typeof requestId === 'string' && requestId && code !== undefined && code !== null && code !== '') {
      const c = typeof code === 'number' ? String(code).padStart(6, '0') : String(code).trim();
      if (c !== e.code) return { ok: false, status: 409, error: 'code-mismatch' };
    }
    let made;
    try {
      made = this.clients.addPaired({ name: e.name, kind: e.kind, scopes: sc });
    } catch (err) {
      this.log.error(`zatwierdzenie parowania: ${redact(err.message)}`);
      return { ok: false, status: 500, error: 'persist-failed' };
    }
    const now = Date.now();
    e.state = 'approved';
    e.doneAt = now;
    e.token = made.token;
    e.clientId = made.client.id;
    this._emit('pair-update', { requestId: e.requestId, state: 'approved', clientId: e.clientId, at: now });
    return { ok: true, clientId: made.client.id, name: made.client.name, kind: made.client.kind, scopes: made.client.scopes };
  }

  reject({ requestId, code } = {}) {
    const e = this._find({ requestId, code });
    if (e === undefined) return { ok: false, status: 400, error: 'bad-request' };
    if (!e) return { ok: false, status: 404, error: 'not-found' };
    if (e.state !== 'pending') return { ok: false, status: 409, error: 'not-pending', state: e.state };
    const now = Date.now();
    e.state = 'rejected';
    e.doneAt = now;
    this.log.info(`odrzucono prośbę o sparowanie „${e.name}” (kod ${e.code})`);
    this._emit('pair-update', { requestId: e.requestId, state: 'rejected', at: now });
    return { ok: true };
  }

  /** Status for the requesting device. An approved request hands out its token once and is deleted. */
  status(requestId) {
    if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) return { ok: false, status: 404, error: 'not-found' };
    this._sweep();
    const e = this._reqs.get(requestId);
    if (!e) return { ok: false, status: 404, error: 'not-found' };
    if (e.state === 'approved') {
      const body = { state: 'approved', token: e.token, clientId: e.clientId };
      e.token = null;
      this._reqs.delete(requestId);
      this.log.info(`urządzenie „${e.name}” odebrało token (${e.clientId})`);
      return { ok: true, body };
    }
    return { ok: true, body: { state: e.state } };
  }

  pending() {
    const now = Date.now();
    return this._pendingEntries().map((e) => ({
      requestId: e.requestId,
      name: e.name,
      kind: e.kind,
      ip: e.ip,
      code: e.code,
      createdAt: e.createdAt,
      expiresAt: e.expiresAt,
      ageMs: now - e.createdAt,
    }));
  }
}
