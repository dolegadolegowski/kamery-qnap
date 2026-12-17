// Minimal levelled logger with secret redaction.
//
// Every line goes through redact(): credentials embedded in URLs
// (scheme://user:pass@host) become scheme://user:***@host, sensitive query
// parameters (token=, password=, ...) are masked, and every string registered
// with registerSecret() is replaced by ***.

import { format } from 'node:util';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const MIN_SECRET_LEN = 4;

const secrets = new Set();
let secretList = [];

/** Registers a string that must never appear in logs. Short strings (< 4 chars) are ignored. */
export function registerSecret(value) {
  if (value === null || value === undefined) return;
  const s = String(value);
  if (s.length < MIN_SECRET_LEN) return;
  const variants = [s];
  try {
    const enc = encodeURIComponent(s);
    if (enc !== s) variants.push(enc);
  } catch { /* lone surrogates */ }
  let added = false;
  for (const v of variants) {
    if (!secrets.has(v)) {
      secrets.add(v);
      added = true;
    }
  }
  if (added) secretList = [...secrets].sort((a, b) => b.length - a.length);
}

/** Test helper: forget every registered secret. */
export function clearSecrets() {
  secrets.clear();
  secretList = [];
}

// scheme://user:password@  (password may itself contain '@'; greedy up to the last '@' before the path)
const URL_CRED_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s:@/?#]*):([^\s/?#]*)@/gi;
const QUERY_SECRET_RE = /([?&](?:token|password|passwd|pass|pwd|secret|key|apikey|api_key|auth|access_token)=)[^&\s#"']+/gi;

/** Returns the input as a string with credentials and registered secrets masked. */
export function redact(input) {
  let s = typeof input === 'string' ? input : String(input);
  s = s.replace(URL_CRED_RE, '$1$2:***@');
  s = s.replace(QUERY_SECRET_RE, '$1***');
  for (const secret of secretList) {
    if (s.includes(secret)) s = s.split(secret).join('***');
  }
  return s;
}

function normalizeLevel(level) {
  const l = String(level || '').toLowerCase();
  return Object.hasOwn(LEVELS, l) ? l : 'info';
}

function defaultSink(line, level) {
  if (level === 'warn' || level === 'error') process.stderr.write(line + '\n');
  else process.stdout.write(line + '\n');
}

/**
 * createLogger({ level, name, sink }) -> { debug, info, warn, error, child(name), setLevel(l), level }
 * sink(line, level) receives the already formatted and redacted line.
 *
 * Taps (DESIGN §13.2.5): addTap(fn) registers fn({at, level, name, msg}) on the state shared by
 * a logger and all its children, so one tap sees every line of the tree (after the level filter,
 * with msg already redacted). It returns a function that removes the tap. LogRing below is the
 * tap behind GET /api/admin/logs.
 */
export function createLogger({ level = process.env.DOMOFON_LOG_LEVEL || 'info', name = '', sink = defaultSink, shared } = {}) {
  const state = shared || { level: normalizeLevel(level), sink, taps: new Set() };
  if (!state.taps) state.taps = new Set();
  const make = (lvl) => (...args) => {
    if (LEVELS[lvl] < LEVELS[state.level]) return;
    let msg;
    try {
      msg = format(...args);
    } catch {
      msg = args.map(String).join(' ');
    }
    const at = Date.now();
    const clean = redact(msg);
    const line = `${new Date(at).toISOString()} ${lvl.toUpperCase().padEnd(5)} ${name ? `[${name}] ` : ''}${clean}`;
    try {
      state.sink(line, lvl);
    } catch { /* never let logging crash the process */ }
    if (state.taps.size) {
      const entry = { at, level: lvl, name, msg: clean };
      for (const tap of state.taps) {
        try {
          tap(entry);
        } catch { /* a broken tap never breaks logging */ }
      }
    }
  };
  return {
    debug: make('debug'),
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
    child(sub) {
      return createLogger({ name: name ? `${name}:${sub}` : String(sub), shared: state });
    },
    /** Same as the module-level registerSecret (integrations get it through their logger). */
    registerSecret,
    redact,
    setLevel(l) {
      state.level = normalizeLevel(l);
    },
    get level() {
      return state.level;
    },
    isEnabled(lvl) {
      return LEVELS[normalizeLevel(lvl)] >= LEVELS[state.level];
    },
    /** Shared sink tap: fn({at, level, name, msg}) for every line of this logger tree. Returns remove(). */
    addTap(fn) {
      if (typeof fn !== 'function') throw new TypeError('addTap needs a function');
      state.taps.add(fn);
      return () => state.taps.delete(fn);
    },
  };
}

const RING_MSG_MAX = 4000;

/**
 * In-memory ring buffer of the last `capacity` log lines (DESIGN §13.2.5), fed by a logger tap:
 *   const ring = new LogRing(2000); const off = log.addTap((e) => ring.push(e));
 * Every line gets a sequence number (1, 2, …; contiguous). read({after, limit}) returns
 *   { lines:[{seq, at, level, name, msg}], last, gap, more, boot }
 * - `after` is exclusive; null/undefined starts at the oldest line still kept.
 * - `gap:true` when `after` is older than the buffer (lines were lost) or newer than the last line
 *   (a cursor from an earlier hub process: `reset:true` too); then the oldest lines are returned.
 * - `last` is the cursor for the next call (seq of the last line returned, else the newest seq).
 * - `boot` identifies this buffer (one per hub process), so a client notices a restart.
 * Messages are redacted again on read, so a secret registered after the line was logged is masked too.
 */
export class LogRing {
  constructor(capacity = 2000) {
    this.capacity = Math.max(1, Math.floor(capacity));
    this._buf = new Array(this.capacity);
    this._start = 0; // index of the oldest entry
    this._size = 0;
    this._seq = 0; // seq of the newest entry
    this.boot = Math.random().toString(16).slice(2, 10).padEnd(8, '0');
  }

  get lastSeq() {
    return this._seq;
  }

  get size() {
    return this._size;
  }

  push({ at = Date.now(), level = 'info', name = '', msg = '' } = {}) {
    let m = String(msg);
    if (m.length > RING_MSG_MAX) m = `${m.slice(0, RING_MSG_MAX)}…`;
    const entry = { seq: ++this._seq, at, level: String(level), name: String(name || ''), msg: m };
    if (this._size < this.capacity) {
      this._buf[(this._start + this._size) % this.capacity] = entry;
      this._size++;
    } else {
      this._buf[this._start] = entry;
      this._start = (this._start + 1) % this.capacity;
    }
    return entry.seq;
  }

  read({ after = null, limit = 200 } = {}) {
    const lim = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 200, this.capacity));
    const newest = this._seq;
    const oldest = this._size ? this._buf[this._start].seq : newest + 1;
    let gap = false;
    let reset = false;
    let from;
    if (after === null || after === undefined) from = oldest;
    else if (after > newest) {
      gap = true;
      reset = true;
      from = oldest;
    } else if (after < oldest - 1) {
      gap = true;
      from = oldest;
    } else from = after + 1;
    const lines = [];
    for (let s = from; s <= newest && lines.length < lim; s++) {
      const e = this._buf[(this._start + (s - oldest)) % this.capacity];
      lines.push({ seq: e.seq, at: e.at, level: e.level, name: e.name, msg: redact(e.msg) });
    }
    let last;
    if (lines.length) last = lines[lines.length - 1].seq;
    else last = after === null || after === undefined || reset ? newest : after;
    const out = { lines, last, gap, more: last < newest, newest, boot: this.boot };
    if (reset) out.reset = true;
    return out;
  }
}

/** Process-wide default logger. */
export const log = createLogger();

/** A logger that drops everything (tests). */
export const silentLog = createLogger({ level: 'silent' });

/** Logger that collects lines into an array (tests). */
export function memoryLogger(level = 'debug') {
  const lines = [];
  const logger = createLogger({ level, sink: (line) => lines.push(line) });
  logger.lines = lines;
  return logger;
}
