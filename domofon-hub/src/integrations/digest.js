// HTTP Digest client (RFC 2617 / RFC 7616 subset) plus the small low-level
// helpers that the other integrations share.
//
// Exports (contract, DESIGN.md §5.1):
//   digestRequest({ method, url, username, password, headers, body, timeoutMs })
//     -> Promise<{ status, headers, body: Buffer }>
//   parseChallenge(header)       -> params object of the first usable Digest challenge, or null
//   buildAuthorization(params)   -> "Digest username=..., ..." header value
//
// Extra exports used by the other integration modules:
//   httpRequest(opts)  -> Promise<{ status, headers, rawHeaders, body: Buffer }>  (one plain request)
//   makeError(code, message, extra)  -> Error with .code
//   safeLog(log)       -> { debug, info, warn, error } that never throws
//   redactUrl(url)     -> url with user:password and token-like query values replaced by ***
//
// Rules implemented here (Hikvision quirks):
//   - a fresh handshake for every call; the nonce is never cached or reused;
//   - uri is the path INCLUDING the query string;
//   - nc and qop are unquoted, nc=00000001, cnonce = 16 random hex digits;
//   - opaque is only sent when the server sent a non-empty one; algorithm is echoed when present;
//   - 401 without a Digest challenge -> NO_CHALLENGE (possibly a locked account, never retried);
//   - 401 after the authenticated attempt -> AUTH (never retried).

import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';

const NOOP = () => {};

/** Build an Error with a `.code` string and optional extra fields. */
export function makeError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) err[k] = v;
    }
  }
  return err;
}

/** Wrap an optional logger so that calls never throw and missing levels are no-ops. */
export function safeLog(log) {
  const pick = (lvl) => {
    const fn = log && typeof log[lvl] === 'function' ? log[lvl] : null;
    if (!fn) return NOOP;
    return (...args) => {
      try {
        fn.apply(log, args);
      } catch {
        /* a broken logger must never break an integration */
      }
    };
  };
  return { debug: pick('debug'), info: pick('info'), warn: pick('warn'), error: pick('error') };
}

/** Hide credentials in URLs (user:pass@ and token/password query values). */
export function redactUrl(url) {
  return String(url)
    .replace(/(\/\/[^/@\s:]*):[^@/\s]*@/g, '$1:***@')
    .replace(/([?&](?:token|password|pass|pwd|key)=)[^&#\s]*/gi, '$1***');
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function deleteHeader(headers, name) {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) delete headers[k];
  }
}

function netError(err, u) {
  const what = err && err.code ? err.code : err && err.message ? err.message : 'błąd sieci';
  return makeError('NET', `Brak połączenia z ${u.host} (${what})`, { cause: err });
}

export const DEADLINE_MSG = 'Przekroczono czas na wykonanie polecenia – nie wysłano kolejnego żądania';
export const ABORTED_MSG = 'Polecenie przerwane (przekroczono czas) – nie wysłano kolejnego żądania';

/**
 * Applies a command budget ({signal, deadline}, both optional) to one request's timeout.
 * Returns the timeout to use, or throws before anything is sent:
 *   - signal already aborted                       -> code ABORTED;
 *   - deadline passed                              -> code TIMEOUT;
 *   - `actuate` and less than the full timeout left -> code TIMEOUT (a request that moves a device
 *     is only started when its whole timeout still fits in the budget, so its outcome is known
 *     before the command's deadline and it never lands after the caller was told "timeout").
 */
export function budgetTimeout({ signal, deadline, actuate = false } = {}, timeoutMs) {
  if (signal && signal.aborted) throw makeError('ABORTED', ABORTED_MSG);
  if (deadline === undefined || deadline === null) return timeoutMs;
  const left = Number(deadline) - Date.now();
  if (!(left > 0)) throw makeError('TIMEOUT', DEADLINE_MSG);
  if (actuate && left < timeoutMs) throw makeError('TIMEOUT', DEADLINE_MSG);
  return Math.min(timeoutMs, left);
}

/**
 * One plain HTTP(S) request. Never throws synchronously.
 * Errors: CONFIG (bad url), TIMEOUT, NET, ABORTED.
 *
 * Optional command budget: `signal` (AbortSignal; abort destroys the socket and rejects with
 * ABORTED), `deadline` (epoch ms; the timeout is clamped to it and nothing is sent once it has
 * passed) and `actuate` (see budgetTimeout()).
 */
export function httpRequest({
  method = 'GET',
  url,
  headers = {},
  body,
  timeoutMs = 5000,
  rejectUnauthorized = false,
  maxBytes = 16 * 1024 * 1024,
  signal,
  deadline,
  actuate = false,
} = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = url instanceof URL ? url : new URL(String(url));
    } catch {
      reject(makeError('CONFIG', 'Nieprawidłowy adres URL'));
      return;
    }
    try {
      timeoutMs = budgetTimeout({ signal, deadline, actuate }, timeoutMs);
    } catch (err) {
      reject(err);
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(makeError('CONFIG', `Nieobsługiwany protokół ${u.protocol}`));
      return;
    }
    const lib = u.protocol === 'https:' ? https : http;
    const hdrs = { ...headers };
    let payload = null;
    if (body !== undefined && body !== null) {
      payload = Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    }
    const m = String(method).toUpperCase();
    if (payload) {
      if (!hasHeader(hdrs, 'content-length')) hdrs['Content-Length'] = String(payload.length);
    } else if (m === 'POST' || m === 'PUT' || m === 'PATCH') {
      if (!hasHeader(hdrs, 'content-length')) hdrs['Content-Length'] = '0';
    }
    if ((u.username || u.password) && !hasHeader(hdrs, 'authorization')) {
      const cred = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
      hdrs.Authorization = 'Basic ' + Buffer.from(cred).toString('base64');
    }
    const opts = {
      method: m,
      hostname: u.hostname.replace(/^\[(.*)\]$/, '$1'),
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: (u.pathname || '/') + u.search,
      headers: hdrs,
      agent: false,
    };
    if (u.protocol === 'https:') opts.rejectUnauthorized = rejectUnauthorized;

    let done = false;
    let timer = null;
    let req = null;
    let onAbort = null;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };
    try {
      req = lib.request(opts, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > maxBytes) {
            finish(makeError('NET', `Odpowiedź z ${u.host} jest zbyt duża`));
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on('end', () =>
          finish(null, {
            status: res.statusCode,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', (e) => finish(netError(e, u)));
        res.on('close', () => {
          if (!res.complete) finish(makeError('NET', `Połączenie z ${u.host} zostało przerwane`));
        });
      });
    } catch (e) {
      finish(makeError('CONFIG', `Nieprawidłowe żądanie: ${e.message}`));
      return;
    }
    req.on('error', (e) => finish(netError(e, u)));
    timer = setTimeout(() => {
      finish(makeError('TIMEOUT', `Przekroczono czas odpowiedzi ${u.host} (${timeoutMs} ms)`));
      req.destroy();
    }, timeoutMs);
    if (signal) {
      onAbort = () => {
        finish(makeError('ABORTED', ABORTED_MSG));
        req.destroy();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (payload) req.end(payload);
    else req.end();
  });
}

// ---------------------------------------------------------------------------
// WWW-Authenticate parsing

const TOKEN_CHAR = /[!#$%&'*+\-.^_`|~0-9A-Za-z]/;

/** Parse one header value into [{scheme, params}] (several challenges may share one header). */
function parseAuthHeader(s) {
  const out = [];
  let cur = null;
  let i = 0;
  const n = s.length;
  const skipWs = () => {
    while (i < n && (s[i] === ' ' || s[i] === '\t')) i++;
  };
  while (i < n) {
    skipWs();
    if (i >= n) break;
    if (s[i] === ',') {
      i++;
      continue;
    }
    const start = i;
    while (i < n && TOKEN_CHAR.test(s[i])) i++;
    const tok = s.slice(start, i);
    if (!tok) {
      i++; // skip a stray character
      continue;
    }
    skipWs();
    if (s[i] === '=' && cur) {
      i++;
      skipWs();
      let val = '';
      if (s[i] === '"') {
        i++;
        while (i < n && s[i] !== '"') {
          if (s[i] === '\\' && i + 1 < n) i++;
          val += s[i];
          i++;
        }
        i++; // closing quote
      } else {
        const vs = i;
        while (i < n && s[i] !== ',' && s[i] !== ' ' && s[i] !== '\t') i++;
        val = s.slice(vs, i);
      }
      cur.params[tok.toLowerCase()] = val;
    } else {
      cur = { scheme: tok, params: {} };
      out.push(cur);
    }
  }
  return out;
}

const SUPPORTED_ALGOS = new Set(['MD5', 'MD5-SESS', 'SHA-256', 'SHA-256-SESS']);

/**
 * Parse WWW-Authenticate value(s) and return the params of the first Digest challenge
 * with a supported algorithm, or null. Keys are lowercase: realm, nonce, qop, opaque,
 * algorithm, stale, domain…
 */
export function parseChallenge(header) {
  if (header === undefined || header === null) return null;
  const list = Array.isArray(header) ? header : [header];
  let firstDigest = null;
  for (const h of list) {
    for (const ch of parseAuthHeader(String(h))) {
      if (ch.scheme.toLowerCase() !== 'digest' || !ch.params.nonce) continue;
      const algo = (ch.params.algorithm || 'MD5').toUpperCase();
      if (SUPPORTED_ALGOS.has(algo)) return ch.params;
      if (!firstDigest) firstDigest = ch.params;
    }
  }
  return firstDigest;
}

function hasher(algorithm) {
  const base = String(algorithm || 'MD5').toUpperCase().replace(/-SESS$/, '');
  if (base === 'MD5') return (s) => crypto.createHash('md5').update(s).digest('hex');
  if (base === 'SHA-256') return (s) => crypto.createHash('sha256').update(s).digest('hex');
  return null;
}

function pickQop(qop) {
  if (!qop) return null;
  const offered = String(qop)
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  if (offered.includes('auth')) return 'auth';
  if (offered.includes('auth-int')) return 'auth-int';
  return null;
}

function quote(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** 16 random hex digits. */
export function makeCnonce() {
  return crypto.randomBytes(8).toString('hex');
}

/**
 * Build the Authorization header value.
 * params: { username, password, realm, nonce, uri, method, qop, nc, cnonce, opaque, algorithm, body }
 * `qop` may be the server's offered list ("auth,auth-int"); "auth" is preferred.
 * Without qop the RFC 2069 form is produced.
 */
export function buildAuthorization(params) {
  const {
    username = '',
    password = '',
    realm = '',
    nonce = '',
    uri = '/',
    method = 'GET',
    qop,
    nc = '00000001',
    opaque,
    algorithm,
    body,
  } = params || {};
  const H = hasher(algorithm);
  if (!H) throw makeError('NO_CHALLENGE', `Nieobsługiwany algorytm Digest: ${algorithm}`);
  const q = pickQop(qop);
  const cnonce = params && params.cnonce ? params.cnonce : makeCnonce();
  let ha1 = H(`${username}:${realm}:${password}`);
  if (/-sess$/i.test(String(algorithm || ''))) ha1 = H(`${ha1}:${nonce}:${cnonce}`);
  const m = String(method).toUpperCase();
  let ha2;
  if (q === 'auth-int') {
    const bodyBuf = body === undefined || body === null ? '' : body;
    const bodyHash = crypto
      .createHash(String(algorithm || 'MD5').toUpperCase().startsWith('SHA-256') ? 'sha256' : 'md5')
      .update(bodyBuf)
      .digest('hex');
    ha2 = H(`${m}:${uri}:${bodyHash}`);
  } else {
    ha2 = H(`${m}:${uri}`);
  }
  const response = q ? H(`${ha1}:${nonce}:${nc}:${cnonce}:${q}:${ha2}`) : H(`${ha1}:${nonce}:${ha2}`);
  const parts = [
    `username="${quote(username)}"`,
    `realm="${quote(realm)}"`,
    `nonce="${quote(nonce)}"`,
    `uri="${quote(uri)}"`,
  ];
  if (algorithm) parts.push(`algorithm=${algorithm}`);
  parts.push(`response="${response}"`);
  if (opaque) parts.push(`opaque="${quote(opaque)}"`);
  if (q) parts.push(`qop=${q}`, `nc=${nc}`, `cnonce="${quote(cnonce)}"`);
  return 'Digest ' + parts.join(', ');
}

function wwwAuthenticateValues(res) {
  const out = [];
  const raw = res.rawHeaders || [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() === 'www-authenticate') out.push(raw[i + 1]);
  }
  if (!out.length && res.headers && res.headers['www-authenticate']) {
    out.push(res.headers['www-authenticate']);
  }
  return out;
}

/**
 * Request with HTTP Digest auth. A fresh handshake is made on every call.
 * Errors: NO_CHALLENGE, AUTH, TIMEOUT, NET, CONFIG, ABORTED.
 * `signal`/`deadline` bound both legs and `actuate` applies to both (a device that allows
 * anonymous access acts on the first leg already).
 */
export async function digestRequest({
  method = 'GET',
  url,
  username,
  password,
  headers = {},
  body,
  timeoutMs = 4000,
  rejectUnauthorized = false,
  maxBytes,
  signal,
  deadline,
  actuate = false,
} = {}) {
  const base = { ...headers };
  deleteHeader(base, 'authorization');
  const common = { method, url, body, timeoutMs, rejectUnauthorized, maxBytes, signal, deadline, actuate };

  const first = await httpRequest({ ...common, headers: base });
  if (first.status !== 401) {
    return { status: first.status, headers: first.headers, body: first.body };
  }
  const values = wwwAuthenticateValues(first);
  const ch = parseChallenge(values);
  if (!ch) {
    throw makeError(
      'NO_CHALLENGE',
      'Urządzenie odrzuciło dostęp bez wyzwania Digest (HTTP 401) – konto może być zablokowane',
      { status: 401, body: first.body },
    );
  }
  if (!SUPPORTED_ALGOS.has(String(ch.algorithm || 'MD5').toUpperCase())) {
    throw makeError('NO_CHALLENGE', `Nieobsługiwany algorytm Digest: ${ch.algorithm}`, { status: 401 });
  }
  if (!username) {
    throw makeError('AUTH', 'Urządzenie wymaga logowania, a nie podano użytkownika', { status: 401 });
  }
  const u = new URL(String(url));
  const uri = (u.pathname || '/') + u.search;
  const authorization = buildAuthorization({
    username,
    password: password ?? '',
    realm: ch.realm ?? '',
    nonce: ch.nonce,
    uri,
    method,
    qop: ch.qop,
    nc: '00000001',
    cnonce: makeCnonce(),
    opaque: ch.opaque,
    algorithm: ch.algorithm,
    body,
  });
  const second = await httpRequest({ ...common, headers: { ...base, Authorization: authorization } });
  if (second.status === 401) {
    throw makeError('AUTH', 'Błędny login lub hasło (HTTP 401)', { status: 401, body: second.body });
  }
  return { status: second.status, headers: second.headers, body: second.body };
}
