// Clients, tokens and scopes (DESIGN.md §12.1).
//
//   const reg = new ClientRegistry({ cfg, stateDir, log, timing })
//   reg.load()                      reads <stateDir>/clients.json (paired clients) and merges them
//   reg.authenticate(token)         -> client record | null   (timing-safe against EVERY token)
//   hasScope(client, scope)         admin implies every scope
//   reg.touch(client)               lastSeenAt (memory; paired clients persisted at most once per minute)
//   reg.list()                      -> [{id, name, kind, scopes, source, createdAt, lastSeenAt, sse}]  (never tokens)
//   reg.me(client)                  -> {id, name, kind, scopes}
//   reg.addPaired({name, kind, scopes}) -> { client: <list entry>, token }   (token returned once, never stored)
//   reg.revoke(id)                  -> {ok:true} | {ok:false, code:'NOT_FOUND'|'CONFIG'}
//   reg.sseOpened(id) / reg.sseClosed(id)
//   reg.flush() / reg.close()
//
// Events: 'change' (a client was added or revoked), 'revoked' (id).
//
// Sources: the built-in client "admin" (server.token), config `clients[]` (source "config", cannot be
// revoked through the API) and paired clients (source "paired") stored in <stateDir>/clients.json.
// The file holds only the SHA-256 of each token, never the token itself; it is written with mode 0600
// through a temp file and rename.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { SCOPES, CLIENT_KINDS, CLIENT_ID_RE, generateToken } from '../config.js';
import { registerSecret, redact, silentLog } from '../log.js';

export const CLIENTS_FILE = 'clients.json';
export const ADMIN_CLIENT = Object.freeze({ id: 'admin', name: 'Administrator', kind: 'other', scopes: Object.freeze(['admin']) });
const FILE_VERSION = 1;
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_TOKEN_LEN = 512;
const DEFAULT_TIMING = Object.freeze({ seenPersistMs: 60000 });

export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest();
}

/** True when `client` holds `scope` (admin implies every scope). A null scope means "public". */
export function hasScope(client, scope) {
  if (!scope) return true;
  if (!client || !Array.isArray(client.scopes)) return false;
  return client.scopes.includes('admin') || client.scopes.includes(scope);
}

// C0/C1 controls, Unicode format characters (bidi overrides U+202A-U+202E and U+2066-U+2069,
// zero-width U+200B-U+200F, U+FEFF, …) and line/paragraph separators: none belongs in a device name,
// and the bidi/zero-width ones can make a pending request look like a different device.
export const NAME_STRIP_RE = /[\u0000-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu;

function cleanName(name, fallback) {
  const s = String(name ?? '')
    .replace(NAME_STRIP_RE, '')
    .trim()
    .slice(0, 40);
  return s || fallback;
}

function validScopes(list) {
  return Array.isArray(list) && list.length > 0 && list.every((s) => SCOPES.includes(s));
}

export class ClientRegistry extends EventEmitter {
  /**
   * @param {object} o
   * @param {object} o.cfg normalized config (server.token, clients[])
   * @param {string|null} [o.stateDir] where clients.json lives; null keeps paired clients in memory only
   * @param {object} [o.log]
   * @param {{seenPersistMs?: number}} [o.timing]
   */
  constructor({ cfg, stateDir = null, log = silentLog, timing = {} } = {}) {
    super();
    this.log = log;
    this.stateDir = stateDir ? path.resolve(stateDir) : null;
    this.file = this.stateDir ? path.join(this.stateDir, CLIENTS_FILE) : null;
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this._records = []; // built-in + config + paired, in that order
    this._sse = new Map();
    this._seenDirty = false;
    this._seenTimer = null;
    this._lastPersistAt = 0;
    this._closed = false;

    const token = cfg?.server?.token;
    if (typeof token === 'string' && token) {
      registerSecret(token);
      this._records.push(this._record({ ...ADMIN_CLIENT, scopes: ['admin'], source: 'config', builtin: true }, hashToken(token)));
    }
    for (const c of cfg?.clients || []) {
      if (!c || typeof c.token !== 'string' || !c.token) continue;
      registerSecret(c.token);
      this._records.push(
        this._record({ id: c.id, name: c.name || c.id, kind: c.kind || 'other', scopes: c.scopes || ['view'], source: 'config' }, hashToken(c.token)),
      );
    }
  }

  _record(fields, hash) {
    return {
      id: fields.id,
      name: fields.name,
      kind: fields.kind,
      scopes: Object.freeze([...fields.scopes]),
      source: fields.source,
      builtin: !!fields.builtin,
      createdAt: fields.createdAt ?? null,
      lastSeenAt: fields.lastSeenAt ?? null,
      hash,
    };
  }

  // ---------------------------------------------------------------- persistence

  /** Loads paired clients from clients.json. Returns {loaded, skipped}. Never throws. */
  load() {
    if (!this.file) return { loaded: 0, skipped: 0 };
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this.log.warn(`nie można odczytać ${CLIENTS_FILE} (${err.code || 'błąd'}) – sparowane urządzenia pominięte`);
      return { loaded: 0, skipped: 0 };
    }
    try {
      const mode = fs.statSync(this.file).mode & 0o777;
      if (mode & 0o077) {
        fs.chmodSync(this.file, 0o600);
        this.log.warn(`${CLIENTS_FILE} miał uprawnienia ${mode.toString(8)} – zmieniono na 600`);
      }
    } catch { /* ignore */ }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      const bad = `${this.file}.uszkodzony-${Date.now()}`;
      try {
        fs.renameSync(this.file, bad);
      } catch { /* ignore */ }
      this.log.warn(`${CLIENTS_FILE} jest uszkodzony – odłożono go jako ${path.basename(bad)}, sparowane urządzenia trzeba sparować ponownie`);
      return { loaded: 0, skipped: 0 };
    }
    const list = data && Array.isArray(data.clients) ? data.clients : [];
    // drop previously loaded paired clients, keep built-in + config
    this._records = this._records.filter((r) => r.source !== 'paired');
    const ids = new Set(this._records.map((r) => r.id));
    let loaded = 0;
    let skipped = 0;
    for (const e of list) {
      const ok =
        e &&
        typeof e.id === 'string' &&
        CLIENT_ID_RE.test(e.id) &&
        typeof e.tokenSha256 === 'string' &&
        HASH_RE.test(e.tokenSha256) &&
        validScopes(e.scopes);
      if (!ok) {
        skipped++;
        continue;
      }
      if (ids.has(e.id)) {
        this.log.warn(`sparowany klient „${e.id}” ma ten sam identyfikator co klient z konfiguracji – pominięty`);
        skipped++;
        continue;
      }
      ids.add(e.id);
      this._records.push(
        this._record(
          {
            id: e.id,
            name: cleanName(e.name, e.id),
            kind: CLIENT_KINDS.includes(e.kind) ? e.kind : 'other',
            scopes: SCOPES.filter((s) => e.scopes.includes(s)),
            source: 'paired',
            createdAt: Number.isFinite(e.createdAt) ? e.createdAt : null,
            lastSeenAt: Number.isFinite(e.lastSeenAt) ? e.lastSeenAt : null,
          },
          Buffer.from(e.tokenSha256, 'hex'),
        ),
      );
      loaded++;
    }
    if (skipped) this.log.warn(`${CLIENTS_FILE}: pominięto ${skipped} niepoprawnych wpisów`);
    if (loaded) this.log.info(`wczytano ${loaded} sparowanych urządzeń`);
    return { loaded, skipped };
  }

  _persist() {
    if (!this.file) return;
    const clients = this._records
      .filter((r) => r.source === 'paired')
      .map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        scopes: [...r.scopes],
        tokenSha256: r.hash.toString('hex'),
        createdAt: r.createdAt,
        lastSeenAt: r.lastSeenAt,
      }));
    const body = JSON.stringify({ version: FILE_VERSION, clients }, null, 2) + '\n';
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const tmp = path.join(this.stateDir, `.${CLIENTS_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'w', 0o600);
      fs.writeSync(fd, body);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, this.file);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch { /* ignore */ }
      }
      try {
        fs.unlinkSync(tmp);
      } catch { /* ignore */ }
      throw err;
    }
    this._lastPersistAt = Date.now();
    this._seenDirty = false;
  }

  _persistSafe(what) {
    try {
      this._persist();
      return true;
    } catch (err) {
      this.log.error(`zapis ${CLIENTS_FILE} (${what}) nie powiódł się: ${redact(err.message)}`);
      return false;
    }
  }

  /** Writes pending lastSeenAt changes now (called on stop). */
  flush() {
    clearTimeout(this._seenTimer);
    this._seenTimer = null;
    if (this._seenDirty) this._persistSafe('lastSeenAt');
  }

  close() {
    this.flush();
    this._closed = true;
  }

  // ---------------------------------------------------------------- auth

  /**
   * Finds the client for a presented token. The candidate is hashed and compared with
   * crypto.timingSafeEqual against every known token hash, without returning early.
   */
  authenticate(candidate) {
    if (typeof candidate !== 'string' || candidate === '' || candidate.length > MAX_TOKEN_LEN) {
      // keep the work roughly constant for rejected shapes as well
      const h = hashToken('');
      for (const r of this._records) crypto.timingSafeEqual(h, r.hash);
      return null;
    }
    const h = hashToken(candidate);
    let found = null;
    for (const r of this._records) {
      const eq = crypto.timingSafeEqual(h, r.hash);
      if (eq && found === null) found = r;
    }
    if (found) registerSecret(candidate); // a token that worked is masked in every later log line
    return found;
  }

  /** Records activity of an authenticated client. */
  touch(rec) {
    if (!rec) return;
    const now = Date.now();
    rec.lastSeenAt = now;
    if (rec.source !== 'paired' || !this.file || this._closed) return;
    this._seenDirty = true;
    if (this._seenTimer) return;
    const wait = Math.max(0, this._lastPersistAt + this.timing.seenPersistMs - now);
    this._seenTimer = setTimeout(() => {
      this._seenTimer = null;
      if (this._seenDirty) this._persistSafe('lastSeenAt');
    }, wait);
    this._seenTimer.unref?.();
  }

  // ---------------------------------------------------------------- queries

  get(id) {
    return this._records.find((r) => r.id === id) || null;
  }

  _entry(r) {
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      scopes: [...r.scopes],
      source: r.source,
      createdAt: r.createdAt,
      lastSeenAt: r.lastSeenAt,
      sse: this._sse.get(r.id) || 0,
    };
  }

  list() {
    return this._records.map((r) => this._entry(r));
  }

  me(rec) {
    return rec ? { id: rec.id, name: rec.name, kind: rec.kind, scopes: [...rec.scopes] } : null;
  }

  sseOpened(id) {
    this._sse.set(id, (this._sse.get(id) || 0) + 1);
  }

  sseClosed(id) {
    const n = (this._sse.get(id) || 0) - 1;
    if (n > 0) this._sse.set(id, n);
    else this._sse.delete(id);
  }

  // ---------------------------------------------------------------- changes

  _newId(kind) {
    for (let i = 0; i < 1000; i++) {
      const id = `${kind}-${crypto.randomBytes(2).toString('hex')}`;
      if (!this.get(id)) return id;
    }
    throw new Error('no free client id');
  }

  /** Creates a paired client with a fresh token; the token is returned once and never stored. */
  addPaired({ name, kind, scopes }) {
    const k = CLIENT_KINDS.includes(kind) ? kind : 'other';
    const sc = validScopes(scopes) ? SCOPES.filter((s) => scopes.includes(s)) : ['view', 'control'];
    const id = this._newId(k);
    let token;
    let hash;
    do {
      token = generateToken();
      hash = hashToken(token);
    } while (this._records.some((r) => r.hash.equals(hash)));
    registerSecret(token);
    const rec = this._record({ id, name: cleanName(name, id), kind: k, scopes: sc, source: 'paired', createdAt: Date.now() }, hash);
    this._records.push(rec);
    if (!this._persistSafe('nowy klient') && this.file) {
      // keep memory and disk consistent: a client that could not be stored is not created
      this._records = this._records.filter((r) => r !== rec);
      const err = new Error('nie można zapisać pliku klientów');
      err.code = 'PERSIST';
      throw err;
    }
    this.log.info(`sparowano urządzenie „${rec.name}” (${rec.id}, uprawnienia: ${sc.join(', ')})`);
    this.emit('change');
    return { client: this._entry(rec), token };
  }

  revoke(id) {
    const rec = this.get(id);
    if (!rec) return { ok: false, code: 'NOT_FOUND' };
    if (rec.source !== 'paired') return { ok: false, code: 'CONFIG' };
    this._records = this._records.filter((r) => r !== rec);
    this._persistSafe('odwołanie');
    this.log.info(`odwołano dostęp urządzenia „${rec.name}” (${rec.id})`);
    this.emit('revoked', rec.id);
    this.emit('change');
    return { ok: true };
  }
}
