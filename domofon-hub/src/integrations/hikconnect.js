// Hik-Connect cloud client and the "hikconnect" door: opens the wicket through the Hik-Connect
// cloud (the protocol of homebridge-hikconnect 1.3.4, re-implemented). Contract: DESIGN.md §5.7.
//
//   const client = new HikConnectClient({ account, password, apiUrl, lock }, {
//     log, stateFile, fetch?, now?, insecureLoopback?, timeoutMs?, backoffMs?, forceMinIntervalMs? })
//     open(budget)          -> { ok:true, ms }            (throws Error with .code, see below)
//     check({ force })      -> info()                      (never throws; ensureSession + device list)
//     info()                -> admin view (GET /api/admin/hikconnect): masked account, no secrets
//     state()               -> { type:'hikconnect', error, hikconnect: { status, lockName } }  (view scope)
//     callStatus(serial, { budget }) -> { status:'idle'|'ring'|'onCall'|'unknown', raw, callerInfo }
//                              (ring source hikconnect-callstatus, hikconnect-ring.js; DESIGN.md §5.8)
//     authState()           -> { configured, problem, latched, latchMessage, sessionValid } (no network)
//     ringSerial()          -> device serial from door.hikconnect.lock, else the first cached lock, or null
//
//   createHikConnectDoor(cfg.door, { log, stateFile, … }) -> { type:'hikconnect', label, open(budget),
//     state(), check({force}), info(), start(), stop(), client }
//
// Wire protocol (all requests carry clientType: 55, lang: en-US, featureCode: <32 hex>):
//   login    POST {base}/v3/users/login/v2            form account=<login>&password=<md5 hex>
//   refresh  PUT  {base}/v3/apigateway/login          form refreshSessionId=<rf>&featureCode=<fc>
//   devices  GET  {base}/v3/userdevices/v1/devices/pagelist?groupId=-1&limit=100&offset=<n>&filter=…
//   unlock   PUT  {base}/v3/devconfig/v1/call/<serial>/<channel>/remote/unlock?srcId=1&lockId=<i>&userType=0
//   status   GET  {base}/v3/devconfig/v1/call/<serial>/status?sessionId=…&clientType=55&lang=en-US&featureCode=…
// (devices and unlock with the header sessionId). A meta.code 1100 on login is a region redirect
// to loginArea.apiDomain, followed once (only within the configured domain) and persisted.
// The call status request is the exception: it carries the auth ONLY in the query and no custom
// header at all (the endpoint rejects them). Its URL therefore contains the sessionId and is never
// put into an error, a log line or state().
//
// Protection of the account (Hik-Connect locks it or asks for a captcha after wrong passwords):
//   - a credential failure (1013, 1014, 1015, 6002, 6003 or any other non-200 meta code on login)
//     LATCHES the client: the latch is stored in the state file, survives restarts, and while it is
//     set open() fails at once without any network call. Only new credentials (another fingerprint)
//     or check({ force: true }) (one login attempt, at most every forceMinIntervalMs) clear it;
//   - transient login failures (HTTP 5xx, timeouts, network, non-JSON, a rate limit 429) back off
//     30 s, 1, 2, 5, 10, 30 min (in memory); open() during a back-off fails at once without a network
//     call. A 429 (HTTP or meta) is never taken for a credential failure (no latch);
//   - background acquisitions (the ring poller: callStatus(), check({ background: true })) have
//     their OWN back-off that never blocks open(): 30 s, 1, 2 min (the network was down: no answer)
//     or up to 10 min (the server answered with an error); every failed login, also one of open(),
//     moves it. So a poll never logs in more often than that, and the first open() after an outage
//     always gets its login attempt (unless open() itself is backing off);
//   - a refresh that fails transiently while the session is still usable is retried after 30 s, 1,
//     2, 5 min (not on every call; one WARN per failure streak); after a successful refresh the next
//     one waits at least 5 min unless the session is about to expire (short-lived sessions);
//   - a rate limit (429 on the call status, the refresh or the login; Retry-After or at least 60 s)
//     starts a client-wide cool-down: the current session is used while it is usable, but no
//     refresh, no login and no call status request is sent until it ends (open() with a usable
//     session still sends its unlock);
//   - an unlock is never repeated, except once after a 401 (the door did not open): new session
//     (refresh, else login), then ONE retry.
//
// State file (<config dir>/state/hikconnect.json, mode 0600, atomic writes, re-read before every
// operation so the CLI and the hub can share it): { featureCode, salt, fingerprint, baseUrl,
// sessionId, rfSessionId, exp, latch, lastLoginAt, locks }. fingerprint = HMAC-SHA256(salt,
// account \n md5(password) \n apiUrl); another fingerprint drops session, latch, locks and baseUrl.
// A valid persisted session is reused across restarts (the hub restarts on every Portal save).
//
// Error codes: CONFIG, AUTH (credentials rejected now, latched), AUTH_LOCKED (latched earlier),
// BACKOFF, RATE (429 / rate-limit cool-down), NET, TIMEOUT, ABORTED, HTTP, PARSE, NO_LOCK, MANY_LOCKS,
// DEVICE; callStatus() also OFFLINE (meta 2003/2009) and SESSION (401: session dropped once, see
// HC_CS_REDROP_MS).
// Secrets (password, its MD5, sessionId, rfSessionId) are registered with the log redactor and are
// never put into a log line, an error, state() or info(). Device serials (part of a lock id) are
// shown to admins only (info(), the CLI), never in state() or an open() error.
//
// Test hook: `insecureLoopback: true` makes requests to an https://127.0.0.1[:port] base go out as
// plain http (the mock server). It is a constructor option only; nothing in config.json sets it.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { registerSecret, redact } from '../log.js';
import { makeError, safeLog, budgetTimeout } from './digest.js';
import { sanitizeLabel } from '../core/sanitize.js';

export const HC_DEFAULT_API_URL = 'https://api.hik-connect.com';
export const HC_LOCK_RE = /^[A-Za-z0-9]{1,64}\/[0-9]{1,3}\/[0-9]{1,2}$/;
export const HC_BACKOFF_MS = Object.freeze([30000, 60000, 120000, 300000, 600000, 1800000]);
// back-off of background logins (ring poller): no answer (network down) / the server answered
export const HC_BG_BACKOFF_MS = Object.freeze([30000, 60000, 120000]);
export const HC_BG_ANSWERED_MAX_MS = 10 * 60 * 1000;
export const HC_REFRESH_RETRY_MS = Object.freeze([30000, 60000, 120000, 300000]);
export const HC_REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;
export const HC_RATE_MIN_MS = 60000;
export const HC_REQUEST_TIMEOUT_MS = 10000;
export const HC_REFRESH_MARGIN_MS = 10 * 60 * 1000; // refresh when less than this is left
export const HC_LOCKS_TTL_MS = 24 * 60 * 60 * 1000;
export const HC_STARTUP_DELAY_MS = 3000;
export const HC_UNLOCK_MIN_MS = 2500; // an unlock is only sent when this much of the budget is left
export const HC_FORCE_MIN_INTERVAL_MS = 30000;
export const HC_CLIENT_TYPE = '55';
export const HC_LANG = 'en-US';
// call status (ring detection): callStatus 1 idle, 2 ringing, 3 call in progress, anything else unknown
// (mapping of the open-source tomasbedrich/hikconnect client); meta 2003/2009 = device offline
export const HC_CALL_STATUS = Object.freeze({ 1: 'idle', 2: 'ring', 3: 'onCall' });
export const HC_OFFLINE_CODES = Object.freeze([2003, 2009]);
// a 401 on the call status drops the session at most once in this window: a session that is
// rejected again right after a renewal is kept (no refresh/login storm at the poll rate)
export const HC_CS_REDROP_MS = 10 * 60 * 1000;
const CS_PATH = '/v3/devconfig/v1/call';
const CALLER_KEYS = ['buildingNo', 'floorNo', 'zoneNo', 'unitNo', 'devNo', 'devType'];
const RETRY_AFTER_MAX_MS = 10 * 60 * 1000;
const DEFAULT_SESSION_MS = 30 * 60 * 1000; // a sessionId without a readable exp claim
const STILL_USABLE_MS = 60 * 1000; // a session this fresh is used when a refresh fails transiently
const LIST_PATH = '/v3/userdevices/v1/devices/pagelist';
const LIST_FILTER = 'TIME_PLAN,CONNECTION,SWITCH,STATUS,STATUS_EXT,WIFI,NODISTURB,P2P,KMS,HIDDNS';
const LIST_LIMIT = 100;
const LIST_MAX_PAGES = 10;
const SERIAL_RE = /^[A-Za-z0-9]{1,64}$/;
const BASE_RE = /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::(\d{1,5}))?$/;
const API_DOMAIN_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)(?::(\d{1,5}))?$/;
const SECRET_MAX = 8192;

// Best-effort meaning of the login meta codes (EZVIZ / Hik-Connect platform). Every one latches.
export const HC_CREDENTIAL_CODES = Object.freeze({
  1013: { text: 'nie ma takiego konta', hint: 'sprawdź login (e-mail lub telefon) i serwer regionu' },
  1014: { text: 'błędne hasło', hint: 'popraw hasło w ustawieniach' },
  1015: {
    text: 'konto zablokowane albo wymaga weryfikacji obrazkowej',
    hint: 'zaloguj się raz w aplikacji Hik-Connect, odczekaj kilka minut i wymuś ponowną próbę',
  },
  6002: {
    text: 'konto wymaga kodu weryfikacyjnego (powiązanie terminala lub weryfikacja dwuetapowa)',
    hint: 'wyłącz w aplikacji Hik-Connect weryfikację logowania i powiązanie terminala',
  },
  6003: {
    text: 'konto wymaga kodu weryfikacyjnego (powiązanie terminala lub weryfikacja dwuetapowa)',
    hint: 'wyłącz w aplikacji Hik-Connect weryfikację logowania i powiązanie terminala',
  },
});
export const HC_LATCHED_SUFFIX = ' (logowanie wstrzymane)';
export const HC_NO_LOCKS_MSG = 'Na koncie Hik-Connect nie ma zamków';
export const HC_NOT_CONFIGURED_MSG = 'Brak loginu lub hasła Hik-Connect (door.hikconnect)';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v !== '' && v.length <= SECRET_MAX;

/** Lowercase MD5 hex of the UTF-8 text (the Hik-Connect login sends the unsalted MD5). */
export function md5Hex(text) {
  return crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
}

/** Expiry of a JWT in epoch ms from its `exp` claim (no signature check), or null. */
export function jwtExpMs(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    const exp = isObj(payload) ? Number(payload.exp) : NaN;
    if (!Number.isFinite(exp) || exp <= 0) return null;
    return exp > 1e12 ? Math.round(exp) : Math.round(exp * 1000);
  } catch {
    return null;
  }
}

/** "j***@example.com" for an e-mail, "***1234" for anything else (phone numbers), "***" when short. */
export function maskAccount(account) {
  const a = typeof account === 'string' ? account.trim() : '';
  if (!a) return null;
  const at = a.lastIndexOf('@');
  if (at > 0 && at < a.length - 1) return `${[...a.slice(0, at)][0]}***${a.slice(at)}`;
  const cps = [...a];
  return cps.length > 6 ? `***${cps.slice(-4).join('')}` : '***';
}

/** "SERIAL/channel/index" -> { id, deviceSerial, channel, lockIndex } or null. */
export function parseLockId(id) {
  if (typeof id !== 'string' || !HC_LOCK_RE.test(id)) return null;
  const [deviceSerial, ch, idx] = id.split('/');
  const channel = Number(ch);
  const lockIndex = Number(idx);
  return { id: `${deviceSerial}/${channel}/${lockIndex}`, deviceSerial, channel, lockIndex };
}

/** Polish latch message for a rejected login (always with the numeric code). */
export function credentialMessage(code) {
  const info = HC_CREDENTIAL_CODES[code] || { text: 'logowanie odrzucone', hint: 'sprawdź login i hasło' };
  return `Hik-Connect: ${info.text} (kod ${code}) – ${info.hint}`;
}

/**
 * Locks of a device list: every (channel, index) of statusInfos[serial].optionals.lockNum (a JSON
 * string such as '{"1":1,"2":0}', or an object). Devices without a status entry or with a malformed
 * lockNum are skipped and logged. Returns [{ id, deviceSerial, deviceName, deviceType, channel, lockIndex }].
 */
export function locksFromDevices(deviceInfos, statusInfos, log) {
  const L = safeLog(log);
  const out = [];
  const seen = new Set();
  const status = isObj(statusInfos) ? statusInfos : {};
  for (const d of Array.isArray(deviceInfos) ? deviceInfos : []) {
    if (!isObj(d)) continue;
    const serial = typeof d.deviceSerial === 'string' ? d.deviceSerial : '';
    const name = sanitizeLabel(typeof d.name === 'string' ? d.name : '', 64) || 'bez nazwy';
    if (!SERIAL_RE.test(serial)) {
      L.warn(`Hik-Connect: urządzenie „${name}” pominięte – nieprawidłowy numer seryjny`);
      continue;
    }
    if (seen.has(serial)) continue;
    seen.add(serial);
    const st = status[serial];
    if (!isObj(st)) {
      L.info(`Hik-Connect: urządzenie „${name}” pominięte – brak informacji o stanie (statusInfos)`);
      continue;
    }
    let lockNum = isObj(st.optionals) ? st.optionals.lockNum : undefined;
    if (lockNum === undefined || lockNum === null || lockNum === '') continue; // not a lock device
    if (typeof lockNum === 'string') {
      try {
        lockNum = JSON.parse(lockNum);
      } catch {
        lockNum = null;
      }
    }
    if (!isObj(lockNum)) {
      L.warn(`Hik-Connect: urządzenie „${name}” pominięte – nieczytelna liczba zamków (lockNum)`);
      continue;
    }
    const channels = Object.entries(lockNum)
      .filter(([ch]) => /^\d{1,3}$/.test(ch))
      .sort((a, b) => Number(a[0]) - Number(b[0]));
    if (channels.length !== Object.keys(lockNum).length) {
      L.warn(`Hik-Connect: urządzenie „${name}” – pominięto nieprawidłowe kanały w lockNum`);
    }
    const deviceType = sanitizeLabel(typeof d.deviceType === 'string' ? d.deviceType : '', 64);
    for (const [ch, cnt] of channels) {
      const n = Number(cnt);
      if (!Number.isInteger(n) || n < 0 || n > 99) {
        L.warn(`Hik-Connect: urządzenie „${name}” – nieprawidłowa liczba zamków kanału ${Number(ch)}`);
        continue;
      }
      for (let i = 0; i < n; i++) {
        out.push({ id: `${serial}/${Number(ch)}/${i}`, deviceSerial: serial, deviceName: name, deviceType, channel: Number(ch), lockIndex: i });
      }
    }
  }
  return out;
}

/** "są 3 zamki" / "jest 5 zamków" (Polish plural). */
function locksPhrase(n) {
  const few = n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14);
  return few ? `są ${n} zamki` : `jest ${n} zamków`;
}

function metaCode(json) {
  if (!isObj(json) || !isObj(json.meta)) return null;
  const c = Number(json.meta.code);
  return Number.isInteger(c) ? c : null;
}

/** Retry-After (seconds or an HTTP date) -> ms within 1 s … 10 min, or null. */
export function retryAfterMs(value, now = Date.now()) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const v = value.trim();
  let ms = /^\d{1,9}$/.test(v) ? Number(v) * 1000 : /[a-z]/i.test(v) ? Date.parse(v) - now : NaN;
  if (!Number.isFinite(ms)) return null;
  ms = Math.min(Math.max(ms, 1000), RETRY_AFTER_MAX_MS);
  return ms;
}

/** callerInfo of a call status: the numeric fields only (nothing else of the answer is kept). */
function cleanCallerInfo(ci) {
  if (!isObj(ci)) return null;
  const out = {};
  for (const k of CALLER_KEYS) {
    const n = Number(ci[k]);
    if (ci[k] !== null && ci[k] !== undefined && ci[k] !== '' && Number.isFinite(n)) out[k] = n;
  }
  return out;
}

function fmtWait(ms) {
  const s = Math.max(1, Math.ceil(ms / 1000));
  if (s < 120) return `${s} s`;
  return `${Math.ceil(s / 60)} min`;
}

function hostOf(base) {
  const m = BASE_RE.exec(base);
  return m ? m[1] : null;
}

const isIpLiteral = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');

/** A region redirect stays inside the configured domain (same host, or the same last two labels). */
function sameDomain(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (isIpLiteral(a) || isIpLiteral(b)) return false;
  const tail = (h) => h.split('.').slice(-2).join('.');
  return a.split('.').length >= 2 && b.split('.').length >= 2 && tail(a) === tail(b);
}

/** `https://host[:port]` (lowercase, no trailing slash) or null. */
export function normalizeBaseUrl(u) {
  if (typeof u !== 'string') return null;
  const s = u.trim().toLowerCase().replace(/\/$/, '');
  const m = BASE_RE.exec(s);
  if (!m) return null;
  if (m[2] !== undefined) {
    const p = Number(m[2]);
    if (!(p >= 1 && p <= 65535)) return null;
    return p === 443 ? `https://${m[1]}` : `https://${m[1]}:${p}`;
  }
  return `https://${m[1]}`;
}

function freshState() {
  return {
    featureCode: crypto.randomBytes(16).toString('hex'),
    salt: crypto.randomBytes(16).toString('hex'),
    fingerprint: null,
    baseUrl: null,
    sessionId: null,
    rfSessionId: null,
    exp: null,
    latch: null,
    lastLoginAt: null,
    locks: null,
  };
}

function validLockItem(x) {
  if (!isObj(x) || typeof x.id !== 'string') return null;
  const p = parseLockId(x.id);
  if (!p || p.deviceSerial !== x.deviceSerial) return null;
  return {
    ...p,
    deviceName: sanitizeLabel(typeof x.deviceName === 'string' ? x.deviceName : '', 64) || 'bez nazwy',
    deviceType: sanitizeLabel(typeof x.deviceType === 'string' ? x.deviceType : '', 64),
  };
}

/** Parsed state file content -> a clean state object (unknown or broken fields dropped). */
function cleanState(raw) {
  const st = freshState();
  if (!isObj(raw)) return { st, repaired: true };
  let repaired = false;
  if (typeof raw.featureCode === 'string' && /^[0-9a-f]{32}$/.test(raw.featureCode)) st.featureCode = raw.featureCode;
  else repaired = true;
  if (typeof raw.salt === 'string' && /^[0-9a-f]{32,128}$/.test(raw.salt)) st.salt = raw.salt;
  else repaired = true;
  st.fingerprint = typeof raw.fingerprint === 'string' ? raw.fingerprint : null;
  st.baseUrl = normalizeBaseUrl(raw.baseUrl);
  st.sessionId = isStr(raw.sessionId) ? raw.sessionId : null;
  st.rfSessionId = isStr(raw.rfSessionId) ? raw.rfSessionId : null;
  st.exp = st.sessionId && Number.isFinite(raw.exp) ? raw.exp : null;
  if (!st.sessionId) st.exp = null;
  if (isObj(raw.latch) && Number.isInteger(raw.latch.code)) {
    // the message is rebuilt from the code: nothing but our own text reaches state()
    st.latch = { code: raw.latch.code, message: credentialMessage(raw.latch.code), at: Number.isFinite(raw.latch.at) ? raw.latch.at : null };
  }
  st.lastLoginAt = Number.isFinite(raw.lastLoginAt) ? raw.lastLoginAt : null;
  if (isObj(raw.locks) && Number.isFinite(raw.locks.at) && Array.isArray(raw.locks.items)) {
    st.locks = { at: raw.locks.at, items: raw.locks.items.map(validLockItem).filter(Boolean) };
  }
  return { st, repaired };
}

function writeFileAtomic(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch { /* ignore */ }
    }
    try {
      fs.unlinkSync(tmp);
    } catch { /* ignore */ }
    throw err;
  }
}

function fileSig(file) {
  try {
    const s = fs.statSync(file);
    return `${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch {
    return null;
  }
}

export class HikConnectClient {
  /**
   * @param {{account?: string, password?: string, apiUrl?: string, lock?: string}} opts door.hikconnect
   * @param {object} deps { log, stateFile, fetch, now, insecureLoopback, timeoutMs, backoffMs, forceMinIntervalMs }
   */
  constructor(opts = {}, deps = {}) {
    this.account = typeof opts.account === 'string' ? opts.account.trim() : '';
    this._password = typeof opts.password === 'string' ? opts.password : '';
    this._md5 = this._password ? md5Hex(this._password) : '';
    registerSecret(this._password);
    registerSecret(this._md5);
    // config.js validates both; a bad value here (a caller that skipped it) disables the client
    // instead of falling back to another server or another lock
    const url = normalizeBaseUrl(opts.apiUrl || HC_DEFAULT_API_URL);
    const lock = typeof opts.lock === 'string' ? opts.lock.trim() : '';
    this.apiUrl = url || HC_DEFAULT_API_URL;
    this.lockId = HC_LOCK_RE.test(lock) ? lock : '';
    this._configProblem = !url
      ? 'Nieprawidłowy serwer Hik-Connect (door.hikconnect.apiUrl)'
      : lock && !this.lockId
        ? 'Nieprawidłowy zamek Hik-Connect (door.hikconnect.lock)'
        : !this.account || !this._password
          ? HC_NOT_CONFIGURED_MSG
          : null;
    this.log = safeLog(deps.log);
    this.stateFile = deps.stateFile || null;
    this._fetch = typeof deps.fetch === 'function' ? deps.fetch : (...a) => globalThis.fetch(...a);
    this.now = typeof deps.now === 'function' ? deps.now : Date.now;
    this.insecureLoopback = deps.insecureLoopback === true;
    this.timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : HC_REQUEST_TIMEOUT_MS;
    this.backoffMs = Array.isArray(deps.backoffMs) && deps.backoffMs.length ? deps.backoffMs.slice() : HC_BACKOFF_MS.slice();
    this.forceMinIntervalMs = Number.isFinite(deps.forceMinIntervalMs) ? deps.forceMinIntervalMs : HC_FORCE_MIN_INTERVAL_MS;
    this.unlockMinMs = Number.isFinite(deps.unlockMinMs) ? deps.unlockMinMs : HC_UNLOCK_MIN_MS;
    const ladder = (v, def) => (Array.isArray(v) && v.length ? v.slice() : def.slice());
    this.bgBackoffMs = ladder(deps.bgBackoffMs, HC_BG_BACKOFF_MS);
    this.bgAnsweredMaxMs = Number.isFinite(deps.bgAnsweredMaxMs) ? deps.bgAnsweredMaxMs : HC_BG_ANSWERED_MAX_MS;
    this.refreshRetryMs = ladder(deps.refreshRetryMs, HC_REFRESH_RETRY_MS);
    this.refreshMinIntervalMs = Number.isFinite(deps.refreshMinIntervalMs) ? deps.refreshMinIntervalMs : HC_REFRESH_MIN_INTERVAL_MS;
    this.rateMinMs = Number.isFinite(deps.rateMinMs) ? deps.rateMinMs : HC_RATE_MIN_MS;
    this._st = null;
    this._sig = undefined; // signature of the state file as last read/written
    this._onDisk = false;
    this._writeFailed = false;
    this._backoffIdx = 0;
    this._backoffUntil = 0; // foreground (open, check): honoured by open()
    this._bgBackoffIdx = 0;
    this._bgBackoffUntil = 0; // background (ring poller) only
    this._bgBackoffMsg = null;
    this._refreshFailIdx = 0;
    this._refreshNotBefore = 0; // no refresh before this while the session is still usable
    this._rateUntil = 0; // rate-limit cool-down: no refresh, login or call status request
    this._lastError = null; // short text (view scope)
    this._lastErrorDetail = null; // admin text (may list lock ids)
    this._lastOkAt = null;
    this._lastCheckAt = null;
    this._lastForcedAt = 0;
    this._flight = null;
    this._flightBg = false;
    this._checkFlight = null;
    this._checkAc = null;
    this._csDropAt = null; // last session drop caused by a call status 401
    this.stats = { logins: 0, refreshes: 0, lists: 0, unlocks: 0, callStatus: 0 };
  }

  get configured() {
    return this._configProblem === null;
  }

  _fingerprint(salt) {
    return crypto.createHmac('sha256', salt).update(`${this.account}\n${this._md5}\n${this.apiUrl}`).digest('hex');
  }

  // ------------------------------------------------------------------ state file

  /** Re-reads the state file when it changed on disk (another process, e.g. the CLI). Never throws. */
  _reload() {
    if (this._st && !this.stateFile) return;
    const sig = this.stateFile ? fileSig(this.stateFile) : null;
    if (this._st && sig === this._sig) return;
    let raw = null;
    let exists = false;
    if (this.stateFile && sig !== null) {
      try {
        raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        exists = true;
      } catch (err) {
        if (this._st) {
          // a broken file never throws away what this process knows (featureCode, latch)
          this._sig = sig;
          this.log.warn(`Hik-Connect: plik stanu nieczytelny (${err.code || 'zły JSON'}) – zostaje stan z pamięci`);
          this._save();
          return;
        }
        this.log.warn(`Hik-Connect: plik stanu nieczytelny (${err.code || 'zły JSON'}) – tworzę nowy`);
      }
    }
    const prevLatch = this._st ? this._st.latch : null;
    const { st, repaired } = raw ? cleanState(raw) : { st: this._st ? { ...this._st } : freshState(), repaired: false };
    let dirty = repaired && exists;
    const fp = this._fingerprint(st.salt);
    if (st.fingerprint !== fp) {
      if (st.fingerprint !== null && (st.sessionId || st.latch || st.locks || st.baseUrl)) {
        this.log.info('Hik-Connect: zmienione dane logowania – zapomniany poprzedni stan (sesja, blokada, zamki)');
      }
      Object.assign(st, { fingerprint: fp, baseUrl: null, sessionId: null, rfSessionId: null, exp: null, latch: null, lastLoginAt: null, locks: null });
      dirty = exists || dirty;
      this._resetBackoffs();
    }
    if (prevLatch && !st.latch) this.log.info('Hik-Connect: blokada logowania zdjęta');
    registerSecret(st.sessionId);
    registerSecret(st.rfSessionId);
    this._st = st;
    this._onDisk = exists;
    this._sig = sig;
    if (dirty) this._save();
  }

  _save() {
    if (!this._st || !this.stateFile) return;
    try {
      writeFileAtomic(this.stateFile, JSON.stringify(this._st, null, 2) + '\n');
      this._sig = fileSig(this.stateFile);
      this._onDisk = true;
      this._writeFailed = false;
    } catch (err) {
      if (!this._writeFailed) this.log.error(`Hik-Connect: zapis pliku stanu nieudany (${err.code || 'błąd'}) – sesja tylko w pamięci`);
      this._writeFailed = true;
    }
  }

  _base() {
    return (this._st && this._st.baseUrl) || this.apiUrl;
  }

  _sessionLeft(now) {
    const st = this._st;
    if (!st || !st.sessionId || !Number.isFinite(st.exp)) return -Infinity;
    return st.exp - now;
  }

  _setSession(sessionId, rfSessionId) {
    const st = this._st;
    registerSecret(sessionId);
    registerSecret(rfSessionId);
    st.sessionId = sessionId;
    st.rfSessionId = isStr(rfSessionId) ? rfSessionId : st.rfSessionId;
    st.exp = jwtExpMs(sessionId) ?? this.now() + DEFAULT_SESSION_MS;
  }

  _dropSession() {
    Object.assign(this._st, { sessionId: null, rfSessionId: null, exp: null });
  }

  // ------------------------------------------------------------------ HTTP

  _wire(url) {
    if (this.insecureLoopback) return url.replace(/^https:\/\/127\.0\.0\.1([:/]|$)/, 'http://127.0.0.1$1');
    return url;
  }

  /**
   * One request. Returns { status, json (undefined = not JSON, null = empty), text, retryAfter }.
   * Throws (with .transient for cloud failures) NET, TIMEOUT, ABORTED, CONFIG. `bare`: no custom
   * header at all (the call status endpoint takes its auth in the query). Errors never quote the URL.
   */
  async _call(method, url, { form, sessionId, budget, actuate = false, bare = false } = {}) {
    const b = budget || {};
    let timeoutMs;
    if (actuate) {
      if (b.signal && b.signal.aborted) throw makeError('ABORTED', 'Polecenie przerwane – nie wysłano żądania otwarcia', { budget: true });
      timeoutMs = this.timeoutMs;
      if (b.deadline !== undefined && b.deadline !== null) {
        const left = Number(b.deadline) - Date.now();
        if (!(left >= this.unlockMinMs)) {
          throw makeError('TIMEOUT', 'Za mało czasu na bezpieczne otwarcie – nie wysłano żądania otwarcia do Hik-Connect', { budget: true });
        }
        timeoutMs = Math.min(timeoutMs, left);
      }
    } else {
      try {
        timeoutMs = budgetTimeout(b, this.timeoutMs);
      } catch (err) {
        err.budget = true;
        throw err;
      }
    }
    const clamped = timeoutMs < this.timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = b.signal ? AbortSignal.any([timeout, b.signal]) : timeout;
    const headers = bare ? {} : { clientType: HC_CLIENT_TYPE, lang: HC_LANG, featureCode: this._st.featureCode };
    let body;
    if (form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(form).toString();
    }
    if (sessionId) headers.sessionId = sessionId;
    const host = hostOf(url.replace(/(https:\/\/[^/?#]+).*$/, '$1')) || 'Hik-Connect';
    const fail = (err) => {
      if (b.signal && b.signal.aborted) return makeError('ABORTED', 'Polecenie przerwane (przekroczono czas)', { budget: true });
      if (timeout.aborted || (err && err.name === 'TimeoutError')) {
        return makeError('TIMEOUT', `Hik-Connect nie odpowiedział w ${Math.round(timeoutMs / 1000)} s`, { transient: !clamped, budget: clamped });
      }
      const why = (err && err.cause && err.cause.code) || (err && err.code) || 'błąd sieci';
      return makeError('NET', `Brak połączenia z Hik-Connect (${host}: ${why})`, { transient: true });
    };
    let res;
    try {
      res = await this._fetch(this._wire(url), { method, headers, body, signal, redirect: 'manual' });
    } catch (err) {
      throw fail(err);
    }
    let text;
    try {
      text = await res.text();
    } catch (err) {
      throw fail(err);
    }
    let json = null;
    if (text.trim() !== '') {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    let retryAfter = null;
    try {
      retryAfter = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
    } catch { /* a test double without headers */ }
    return { status: res.status, json, text, retryAfter };
  }

  _cleanServerMessage(json) {
    const m = isObj(json) && isObj(json.meta) && typeof json.meta.message === 'string' ? json.meta.message : '';
    let s = sanitizeLabel(m, 120) || '';
    if (this.account) s = s.split(this.account).join(maskAccount(this.account));
    return redact(s);
  }

  // ------------------------------------------------------------------ session

  /**
   * A valid sessionId (single flight: concurrent callers share one acquisition). opts.background:
   * the ring poller (own login back-off, see the header). A foreground caller never inherits the
   * background back-off of a flight it joined: it acquires again itself.
   */
  _session(opts = {}) {
    const bg = opts.background === true;
    if (this._flight) {
      if (!this._flightBg || bg) return this._flight;
      return this._flight.catch((err) => {
        if (err && err.bgOnly) return this._session(opts);
        throw err;
      });
    }
    this._flightBg = bg;
    this._flight = this._acquire(opts).finally(() => {
      this._flight = null;
      this._flightBg = false;
    });
    return this._flight;
  }

  _resetBackoffs() {
    this._backoffIdx = 0;
    this._backoffUntil = 0;
    this._bgBackoffIdx = 0;
    this._bgBackoffUntil = 0;
    this._bgBackoffMsg = null;
    this._refreshFailIdx = 0;
    this._refreshNotBefore = 0;
    this._rateUntil = 0;
  }

  /** A 429 (HTTP or meta): client-wide cool-down of Retry-After, at least rateMinMs. Returns it. */
  _noteRate(retryAfter) {
    const now = this.now();
    const wait = Math.max(retryAfterMs(retryAfter, now) ?? 0, this.rateMinMs);
    this._rateUntil = Math.max(this._rateUntil, now + wait);
    return wait;
  }

  _rateError(now) {
    return makeError('RATE', `Hik-Connect ogranicza liczbę zapytań – następna próba za ${fmtWait(this._rateUntil - now)}`, {
      retryAfterMs: this._rateUntil - now,
    });
  }

  _lockedError() {
    const l = this._st.latch;
    return makeError('AUTH_LOCKED', `${l.message}${HC_LATCHED_SUFFIX}`, { latchCode: l.code });
  }

  _backoffError(now) {
    return makeError('BACKOFF', `Hik-Connect chwilowo niedostępny – spróbuj za ${fmtWait(this._backoffUntil - now)}`, {
      retryAfterMs: this._backoffUntil - now,
    });
  }

  /** Background back-off: the text of the failed login (stable, so the poller logs it once). */
  _bgBackoffError(now) {
    return makeError('BACKOFF', this._bgBackoffMsg || `Hik-Connect chwilowo niedostępny – spróbuj za ${fmtWait(this._bgBackoffUntil - now)}`, {
      retryAfterMs: this._bgBackoffUntil - now,
      bgOnly: true,
    });
  }

  async _acquire({ force = false, budget, background = false } = {}) {
    this._reload();
    if (!this.configured) throw makeError('CONFIG', this._configProblem);
    if (this._st.latch) throw this._lockedError();
    let now = this.now();
    if (this._sessionLeft(now) > HC_REFRESH_MARGIN_MS) return this._st.sessionId;
    const usable = this._sessionLeft(now) > STILL_USABLE_MS;
    if (!force) {
      // a refresh failed transiently a moment ago, or one succeeded recently: no refresh yet
      if (usable && now < this._refreshNotBefore) return this._st.sessionId;
      // rate limited: no refresh and no login until the cool-down ends
      if (this._rateUntil > now) {
        if (usable) return this._st.sessionId;
        throw this._rateError(now);
      }
      const until = background ? this._bgBackoffUntil : this._backoffUntil;
      if (until > now) {
        if (usable) return this._st.sessionId;
        throw background ? this._bgBackoffError(now) : this._backoffError(now);
      }
    }
    if (this._st.rfSessionId) {
      let ok = false;
      try {
        ok = await this._refresh(budget);
      } catch (err) {
        if (!err.transient) throw err;
        now = this.now();
        if (this._sessionLeft(now) > STILL_USABLE_MS) {
          const step = this.refreshRetryMs[Math.min(this._refreshFailIdx, this.refreshRetryMs.length - 1)];
          this._refreshFailIdx++;
          this._refreshNotBefore = now + step;
          const text = `Hik-Connect: odświeżenie sesji nieudane (${err.message}) – używam bieżącej sesji, ponowna próba za ${fmtWait(step)}`;
          if (this._refreshFailIdx === 1) this.log.warn(text);
          else this.log.debug(text);
          return this._st.sessionId;
        }
        if (this._rateUntil > now && !force) throw this._rateError(now);
        const text = `Hik-Connect: odświeżenie sesji nieudane (${err.message}) – loguję się ponownie`;
        if (background && this._bgBackoffIdx > 0) this.log.debug(text);
        else this.log.warn(text);
      }
      if (ok) return this._st.sessionId;
    }
    return this._loginWithBackoff(budget, { background });
  }

  async _refresh(budget) {
    const st = this._st;
    this.stats.refreshes++;
    const r = await this._call('PUT', `${this._base()}/v3/apigateway/login`, {
      form: { refreshSessionId: st.rfSessionId, featureCode: st.featureCode },
      budget,
    });
    const code = metaCode(r.json);
    const si = isObj(r.json) ? r.json.sessionInfo : null;
    if (r.status >= 200 && r.status < 300 && code === 200 && isObj(si) && isStr(si.sessionId)) {
      this._setSession(si.sessionId, si.refreshSessionId);
      this._save();
      // the cloud answers again: no login back-off is needed any more
      this._backoffIdx = 0;
      this._backoffUntil = 0;
      this._bgBackoffIdx = 0;
      this._bgBackoffUntil = 0;
      this._bgBackoffMsg = null;
      this._refreshFailIdx = 0;
      this._refreshNotBefore = this.now() + this.refreshMinIntervalMs; // short-lived sessions
      this.log.info('Hik-Connect: sesja odświeżona');
      return true;
    }
    if (r.status === 429 || code === 429) {
      const wait = this._noteRate(r.retryAfter);
      throw makeError('RATE', `Hik-Connect ogranicza liczbę zapytań (${r.status === 429 ? 'HTTP 429' : 'kod 429'}) – wstrzymane na ${fmtWait(wait)}`, {
        transient: true,
        retryAfterMs: wait,
        status: r.status,
      });
    }
    // only an explicit meta code rejects the refresh token; 5xx, an HTML/WAF page or a 4xx
    // without a meta code is a cloud failure and keeps the session
    if (r.status >= 500 || code === null) {
      throw makeError('HTTP', `Hik-Connect: odświeżenie sesji nieudane (HTTP ${r.status})`, { transient: true, status: r.status });
    }
    this.log.info(`Hik-Connect: odświeżenie sesji odrzucone (kod ${code}) – potrzebne logowanie`);
    this._dropSession();
    this._save();
    return false;
  }

  /**
   * Login with the back-offs. Every transient failure moves the background back-off (short: no
   * answer; up to bgAnsweredMaxMs: the server answered); only a foreground failure (open, check)
   * moves the foreground back-off that open() honours.
   */
  async _loginWithBackoff(budget, { background = false } = {}) {
    try {
      await this._login(budget);
      this._resetBackoffs();
      this._refreshNotBefore = this.now() + this.refreshMinIntervalMs; // short-lived sessions
      return this._st.sessionId;
    } catch (err) {
      if (err.transient && !err.budget) {
        const now = this.now();
        const extra = Number(err.retryAfterMs) || 0;
        const answered = err.code === 'HTTP' || err.code === 'PARSE' || err.code === 'RATE';
        const i = this._bgBackoffIdx;
        const bgStep = answered
          ? Math.min(this.backoffMs[Math.min(i, this.backoffMs.length - 1)], this.bgAnsweredMaxMs)
          : this.bgBackoffMs[Math.min(i, this.bgBackoffMs.length - 1)];
        const bgDelay = Math.max(bgStep, extra);
        this._bgBackoffIdx++;
        this._bgBackoffUntil = now + bgDelay;
        let delay = bgDelay;
        if (!background) {
          delay = Math.max(this.backoffMs[Math.min(this._backoffIdx, this.backoffMs.length - 1)], extra);
          this._backoffIdx++;
          this._backoffUntil = now + delay;
        }
        err.message = `${err.message} – następna próba logowania za ${fmtWait(delay)}`;
        err.retryAfterMs = delay;
        if (background) {
          this._bgBackoffMsg = err.message;
          // one WARN per failure streak of the poller (it reports its own errors too)
          if (i === 0) this.log.warn(`Hik-Connect: logowanie nieudane: ${err.message}`);
          else this.log.debug(`Hik-Connect: logowanie nieudane: ${err.message}`);
        } else {
          this.log.warn(`Hik-Connect: logowanie nieudane: ${err.message}`);
        }
      }
      throw err;
    }
  }

  async _login(budget) {
    if (!this._onDisk) this._save(); // the featureCode is fixed before it is ever sent
    const attempt = (base) => {
      this.stats.logins++;
      return this._call('POST', `${base}/v3/users/login/v2`, { form: { account: this.account, password: this._md5 }, budget });
    };
    // a rate limit is never a credential failure: no latch, a back-off of at least Retry-After
    const rateCheck = (res, c) => {
      if (res.status !== 429 && c !== 429) return;
      const wait = this._noteRate(res.retryAfter);
      throw makeError('RATE', `Hik-Connect ogranicza liczbę zapytań (${res.status === 429 ? 'HTTP 429' : 'kod 429'}) przy logowaniu`, {
        transient: true,
        retryAfterMs: wait,
        status: res.status,
      });
    };
    let base = this._base();
    let r = await attempt(base);
    let code = r.status < 500 ? metaCode(r.json) : null;
    rateCheck(r, code);
    if (code === 1100) {
      const target = this._redirectTarget(r.json, base);
      this.log.info(`Hik-Connect: logowanie przekierowane do serwera regionu ${hostOf(target)}`);
      base = target;
      r = await attempt(base);
      code = r.status < 500 ? metaCode(r.json) : null;
      rateCheck(r, code);
      if (code === 1100) {
        throw makeError('PARSE', 'Hik-Connect: ponowne przekierowanie regionu – ustaw serwer ręcznie (door.hikconnect.apiUrl)', { transient: true });
      }
    }
    if (code === 200 && r.status >= 200 && r.status < 300) {
      const ls = isObj(r.json) ? r.json.loginSession : null;
      if (!isObj(ls) || !isStr(ls.sessionId)) {
        throw makeError('PARSE', 'Hik-Connect: nieoczekiwana odpowiedź na logowanie (brak sesji)', { transient: true });
      }
      this._setSession(ls.sessionId, ls.rfSessionId);
      const st = this._st;
      st.rfSessionId = isStr(ls.rfSessionId) ? ls.rfSessionId : null;
      st.baseUrl = base === this.apiUrl ? null : base;
      st.lastLoginAt = this.now();
      st.latch = null;
      this._save();
      this.log.info(`Hik-Connect: zalogowano (${hostOf(base)})`);
      return;
    }
    if (code !== null && code !== 200) {
      this._latch(code, this._cleanServerMessage(r.json));
      throw makeError('AUTH', this._st.latch.message, { latchCode: code });
    }
    if (r.status >= 500) throw makeError('HTTP', `Hik-Connect niedostępny (HTTP ${r.status})`, { transient: true, status: r.status });
    if (r.json === undefined || r.json === null) {
      throw makeError('PARSE', `Hik-Connect: nieoczekiwana odpowiedź na logowanie (HTTP ${r.status})`, { transient: true, status: r.status });
    }
    throw makeError('HTTP', `Hik-Connect: logowanie nieudane (HTTP ${r.status})`, { transient: true, status: r.status });
  }

  _redirectTarget(json, base) {
    const area = isObj(json) && isObj(json.loginArea) ? json.loginArea : {};
    let dom = typeof area.apiDomain === 'string' ? area.apiDomain.trim() : '';
    dom = dom.replace(/^https:\/\//i, '').replace(/\/$/, '');
    const m = API_DOMAIN_RE.exec(dom);
    const target = m ? normalizeBaseUrl(`https://${dom}`) : null;
    if (!target) throw makeError('PARSE', 'Hik-Connect: przekierowanie regionu bez poprawnego adresu serwera', { transient: true });
    const from = hostOf(base);
    const to = hostOf(target);
    const loopbackTest = this.insecureLoopback && from === '127.0.0.1' && to === '127.0.0.1';
    if (!loopbackTest && !sameDomain(from, to)) {
      throw makeError('PARSE', `Hik-Connect przekierował logowanie poza domenę ${from} – ustaw serwer ręcznie (door.hikconnect.apiUrl)`, { transient: true });
    }
    return target;
  }

  _latch(code, serverMessage) {
    const message = credentialMessage(code);
    this._st.latch = { code, message, at: this.now() };
    this._dropSession();
    this._save();
    this.log.error(`${message} – logowanie wstrzymane do zmiany danych lub wymuszenia (ochrona konta przed blokadą)${serverMessage ? `; odpowiedź serwera: ${serverMessage}` : ''}`);
  }

  _invalidateSession() {
    if (this._st) {
      this._st.exp = 0; // keeps rfSessionId: the next acquisition refreshes first
      this._save();
    }
  }

  // ------------------------------------------------------------------ devices and locks

  async _listOnce(sid, budget) {
    const devices = [];
    const statusInfos = {};
    for (let page = 0; page < LIST_MAX_PAGES; page++) {
      const url = `${this._base()}${LIST_PATH}?groupId=-1&limit=${LIST_LIMIT}&offset=${page * LIST_LIMIT}&filter=${LIST_FILTER}`;
      this.stats.lists++;
      const r = await this._call('GET', url, { sessionId: sid, budget });
      const code = metaCode(r.json);
      if (r.status === 401 || code === 401) return null;
      if (r.status < 200 || r.status >= 300 || code !== 200 || !isObj(r.json)) {
        const why = code !== null && code !== 200 ? `kod ${code}` : `HTTP ${r.status}`;
        throw makeError(r.status >= 500 ? 'HTTP' : 'DEVICE', `Hik-Connect: odczyt listy urządzeń nieudany (${why})`, { status: r.status });
      }
      const infos = Array.isArray(r.json.deviceInfos) ? r.json.deviceInfos : [];
      devices.push(...infos);
      if (isObj(r.json.statusInfos)) Object.assign(statusInfos, r.json.statusInfos);
      if (infos.length < LIST_LIMIT) break;
    }
    return locksFromDevices(devices, statusInfos, this.log);
  }

  /** Device list -> locks (cached in the state file); a 401 renews the session once. */
  async _listLocks(sid, budget, { background = false } = {}) {
    let items = await this._listOnce(sid, budget);
    if (items === null) {
      this.log.warn('Hik-Connect: sesja odrzucona przy odczycie listy urządzeń (401) – odnawiam sesję');
      this._invalidateSession();
      const sid2 = await this._session({ budget, background });
      items = await this._listOnce(sid2, budget);
      if (items === null) throw makeError('DEVICE', 'Hik-Connect odrzucił odczyt listy urządzeń mimo nowej sesji (401)');
    }
    this._st.locks = { at: this.now(), items };
    this._save();
    return items;
  }

  _cachedLocks() {
    const l = this._st && this._st.locks;
    return l && Array.isArray(l.items) ? l : null;
  }

  _pick(items) {
    if (items.length === 1) return items[0];
    if (items.length === 0) throw makeError('NO_LOCK', HC_NO_LOCKS_MSG);
    const list = items.map((i) => `${i.id} (${i.deviceName})`).join(', ');
    const head = `Na koncie Hik-Connect ${locksPhrase(items.length)} – wybierz jeden w ustawieniach (door.hikconnect.lock)`;
    throw makeError('MANY_LOCKS', head, { detail: `${head}: ${list}` });
  }

  /** The lock to open: the configured one directly, else the only lock (cached for 24 h). */
  async _lockForOpen(sid, budget) {
    if (this.lockId) return this._configuredLock();
    const c = this._cachedLocks();
    if (c && this.now() - c.at < HC_LOCKS_TTL_MS && c.items.length === 1) return c.items[0];
    return this._pick(await this._listLocks(sid, budget));
  }

  _configuredLock() {
    const p = parseLockId(this.lockId);
    const c = this._cachedLocks();
    const known = c ? c.items.find((i) => i.id === p.id) : null;
    return { ...p, deviceName: known ? known.deviceName : null, deviceType: known ? known.deviceType : null };
  }

  /** 'ok' or 'auth' (401: the door did not open); throws for every other outcome (never retried). */
  async _unlockOnce(lock, sid, budget) {
    const url = `${this._base()}/v3/devconfig/v1/call/${encodeURIComponent(lock.deviceSerial)}/${lock.channel}/remote/unlock?srcId=1&lockId=${lock.lockIndex}&userType=0`;
    this.stats.unlocks++;
    let r;
    try {
      r = await this._call('PUT', url, { sessionId: sid, budget, actuate: true });
    } catch (err) {
      if (err.code === 'TIMEOUT' && !err.budget) err.message = 'Hik-Connect nie potwierdził otwarcia – stan furtki nieznany';
      if (err.code === 'ABORTED') err.message = 'Otwieranie przerwane (przekroczono czas) – stan furtki nieznany';
      err.transient = false;
      throw err;
    }
    const code = metaCode(r.json);
    if (r.status === 401 || code === 401) return 'auth';
    if (r.status >= 200 && r.status < 300 && (r.json === null || code === 200)) return 'ok';
    const msg = this._cleanServerMessage(r.json);
    if (r.status >= 200 && r.status < 300 && code === null) {
      throw makeError('DEVICE', `Hik-Connect: nieoczekiwana odpowiedź na otwarcie (HTTP ${r.status}) – stan furtki nieznany`, { status: r.status });
    }
    if (code !== null) {
      throw makeError('DEVICE', `Hik-Connect odrzucił otwarcie (kod ${code}${msg ? `: ${msg}` : ''})`, { status: r.status, hcCode: code });
    }
    throw makeError(r.status >= 500 ? 'HTTP' : 'DEVICE', `Hik-Connect odrzucił otwarcie (HTTP ${r.status})`, { status: r.status });
  }

  // ------------------------------------------------------------------ public

  /** Opens the configured (or the only) lock. budget: { signal, deadline } from the controller. */
  async open(budget = {}) {
    const t0 = Date.now();
    try {
      this._reload();
      let sid = await this._session({ budget });
      const lock = await this._lockForOpen(sid, budget);
      let r = await this._unlockOnce(lock, sid, budget);
      if (r === 'auth') {
        this.log.warn('Hik-Connect: sesja odrzucona przy otwieraniu (401) – odnawiam sesję i ponawiam raz');
        this._invalidateSession();
        sid = await this._session({ budget });
        r = await this._unlockOnce(lock, sid, budget);
        if (r === 'auth') {
          throw makeError('DEVICE', 'Hik-Connect odmówił otwarcia mimo nowej sesji (401) – konto może nie mieć uprawnień do zamka (konto udostępnione lub gościa)');
        }
      }
      this._setError(null);
      this._lastOkAt = this.now();
      this.log.info(`Hik-Connect: polecenie otwarcia przyjęte (${lock.deviceName || 'zamek z ustawień'})`);
      return { ok: true, ms: Date.now() - t0 };
    } catch (err) {
      this._setError(err);
      throw err;
    }
  }

  _setError(err) {
    if (!err) {
      this._lastError = null;
      this._lastErrorDetail = null;
      return;
    }
    const msg = redact(err.message || String(err));
    this._lastError = msg;
    this._lastErrorDetail = err.detail ? redact(err.detail) : msg;
  }

  /**
   * ensureSession + device list (admin "Sprawdź połączenie"). force: clears the latch and the back-off
   * and allows exactly one login attempt (at most once per forceMinIntervalMs). background: the ring
   * poller's device discovery (background login back-off, never blocks open()). Never throws.
   */
  check({ force = false, background = false } = {}) {
    if (!this._checkFlight) {
      this._checkFlight = this._check(force === true, background === true && force !== true).finally(() => {
        this._checkFlight = null;
      });
    }
    return this._checkFlight;
  }

  async _check(force, background = false) {
    const ac = new AbortController();
    this._checkAc = ac;
    const budget = { signal: ac.signal };
    try {
      this._reload();
      const now = this.now();
      this._lastCheckAt = now;
      if (force) {
        const wait = this._lastForcedAt ? this._lastForcedAt + this.forceMinIntervalMs - now : 0;
        if (wait > 0) {
          // too soon after the previous forced attempt: nothing is cleared or sent
          return { ...this.info(), error: `Ponowne logowanie można wymusić za ${fmtWait(wait)}` };
        }
        this._lastForcedAt = now;
        if (this._st.latch) {
          this.log.warn(`Hik-Connect: blokada logowania (kod ${this._st.latch.code}) zdjęta na żądanie – jedna próba logowania`);
          this._st.latch = null;
          this._save();
        }
        this._resetBackoffs();
      }
      const sid = await this._session({ force, budget, background });
      const items = await this._listLocks(sid, budget, { background });
      if (this.lockId) {
        if (!items.some((i) => i.id === parseLockId(this.lockId).id)) {
          const avail = items.map((i) => `${i.id} (${i.deviceName})`).join(', ') || 'brak';
          throw makeError('NO_LOCK', 'Zamka ustawionego w door.hikconnect.lock nie ma na koncie Hik-Connect', {
            detail: `Zamka ustawionego w door.hikconnect.lock nie ma na koncie Hik-Connect – dostępne: ${avail}`,
          });
        }
      } else {
        this._pick(items);
      }
      this._setError(null);
      this._lastOkAt = this.now();
    } catch (err) {
      this._setError(err);
    } finally {
      if (this._checkAc === ac) this._checkAc = null;
    }
    return this.info();
  }

  /** Aborts a running check (hub shutdown). */
  abort() {
    if (this._checkAc) this._checkAc.abort();
  }

  // ------------------------------------------------------------------ call status (ring detection)

  /**
   * Call status of a door station (ring source hikconnect-callstatus, DESIGN.md §5.8):
   *   GET {base}/v3/devconfig/v1/call/<serial>/status?sessionId=…&clientType=55&lang=en-US&featureCode=…
   * The auth travels ONLY in the query and no custom header is sent. The session comes from
   * _session({ background: true }) (single flight, latch, the background back-off that never blocks
   * open(), refresh throttling, rate cool-down), never with the budget: a poll never logs in while a
   * valid session exists or while latched, and a slow login is not cut short by the poll timeout
   * (which would skip the login back-off). During a rate-limit cool-down nothing is sent (RATE).
   * `budget` {signal, deadline} limits the status request only.
   * Returns { status: 'idle'|'ring'|'onCall'|'unknown', raw: number|null, callerInfo: object|null }.
   * Throws (Error .code): CONFIG, AUTH, AUTH_LOCKED, BACKOFF, NET, TIMEOUT, ABORTED and
   *   OFFLINE  meta 2003/2009 (device offline in the cloud; not an auth problem, the session stays);
   *   SESSION  HTTP 401 or meta 401: the session is dropped (.dropped true) and the next call renews
   *            it (refresh first); a second 401 within HC_CS_REDROP_MS keeps it (.dropped false);
   *   RATE     HTTP 429 or meta 429 (.retryAfterMs from Retry-After when sent);
   *   HTTP     any other non-2xx (.transient for 5xx); PARSE no readable data; DEVICE other meta codes.
   * Messages never contain the URL, the sessionId, the serial or the server's text.
   */
  async callStatus(serial, { budget } = {}) {
    const s = typeof serial === 'string' ? serial.trim() : '';
    if (!SERIAL_RE.test(s)) throw makeError('CONFIG', 'Nieprawidłowy numer seryjny urządzenia Hik-Connect (dzwonek)');
    this._reload();
    const sid = await this._session({ background: true });
    if (this._rateUntil > this.now()) throw this._rateError(this.now());
    const q = new URLSearchParams({ sessionId: sid, clientType: HC_CLIENT_TYPE, lang: HC_LANG, featureCode: this._st.featureCode });
    this.stats.callStatus++;
    const r = await this._call('GET', `${this._base()}${CS_PATH}/${encodeURIComponent(s)}/status?${q}`, { budget, bare: true });
    const code = metaCode(r.json);
    if (r.status === 401 || code === 401) {
      const now = this.now();
      if (this._csDropAt !== null && now - this._csDropAt < HC_CS_REDROP_MS) {
        throw makeError('SESSION', 'Hik-Connect odrzuca odczyt stanu dzwonka mimo odnowionej sesji (401) – konto może nie mieć uprawnień do domofonu', { dropped: false, status: r.status });
      }
      this._csDropAt = now;
      this.log.warn('Hik-Connect: sesja odrzucona przy odczycie stanu dzwonka (401) – sesja zostanie odnowiona');
      if (this._st.sessionId === sid) this._invalidateSession();
      throw makeError('SESSION', 'Hik-Connect odrzucił sesję przy odczycie stanu dzwonka (401) – odnawiam sesję', { dropped: true, status: r.status });
    }
    if (r.status === 429 || code === 429) {
      const wait = retryAfterMs(r.retryAfter, this.now());
      this._noteRate(r.retryAfter); // client-wide: no refresh / login / status request meanwhile
      throw makeError('RATE', `Hik-Connect ogranicza liczbę zapytań (${r.status === 429 ? 'HTTP 429' : 'kod 429'}) – odczyt stanu dzwonka wstrzymany${wait ? ` na ${fmtWait(wait)}` : ''}`, { retryAfterMs: wait ?? undefined, status: r.status });
    }
    if (r.status < 200 || r.status >= 300) {
      throw makeError('HTTP', `Hik-Connect: odczyt stanu dzwonka nieudany (HTTP ${r.status})`, { status: r.status, transient: r.status >= 500 });
    }
    if (!isObj(r.json) || code === null) {
      throw makeError('PARSE', `Hik-Connect: nieoczekiwana odpowiedź na odczyt stanu dzwonka (HTTP ${r.status})`, { status: r.status });
    }
    if (HC_OFFLINE_CODES.includes(code)) {
      throw makeError('OFFLINE', `Domofon jest niedostępny w Hik-Connect – urządzenie offline albo bez sieci (kod ${code})`, { hcCode: code });
    }
    if (code !== 200) throw makeError('DEVICE', `Hik-Connect odrzucił odczyt stanu dzwonka (kod ${code})`, { hcCode: code });
    let data = r.json.data;
    if (typeof data === 'string') {
      try {
        data = JSON.parse(data);
      } catch {
        data = null;
      }
    }
    if (!isObj(data) || data.callStatus === undefined || data.callStatus === null || data.callStatus === '') {
      throw makeError('PARSE', 'Hik-Connect: odpowiedź bez stanu dzwonka (data.callStatus)', { status: r.status });
    }
    const n = Number(data.callStatus);
    const raw = Number.isFinite(n) ? n : null;
    return { status: (raw !== null && HC_CALL_STATUS[raw]) || 'unknown', raw, callerInfo: cleanCallerInfo(data.callerInfo) };
  }

  /** Local view for the ring poller (no network; re-reads the state file). Never throws. */
  authState() {
    try {
      this._reload();
    } catch { /* never throws */ }
    const st = this._st;
    const latch = st ? st.latch : null;
    return {
      configured: this.configured,
      problem: this._configProblem,
      latched: !!latch,
      latchMessage: latch ? `${latch.message}${HC_LATCHED_SUFFIX}` : null,
      sessionValid: this._sessionLeft(this.now()) > 0,
    };
  }

  /** Device serial for the ring poller: door.hikconnect.lock, else the first cached lock, else null. */
  ringSerial() {
    if (this.lockId) return parseLockId(this.lockId).deviceSerial;
    try {
      this._reload();
    } catch { /* never throws */ }
    const c = this._cachedLocks();
    return c && c.items.length ? c.items[0].deviceSerial : null;
  }

  _status(now) {
    if (!this.configured) return 'error';
    if (this._st.latch) return 'latched';
    if (this._backoffUntil > now) return 'backoff';
    if (this._lastError) return 'error';
    if (this._lastOkAt) return 'ok';
    return 'unknown';
  }

  _errorText(admin, now) {
    if (!this.configured) return this._configProblem;
    if (this._st.latch) return `${this._st.latch.message}${HC_LATCHED_SUFFIX}`;
    if (this._backoffUntil > now) return this._backoffError(now).message;
    return admin ? this._lastErrorDetail : this._lastError;
  }

  _currentLock() {
    if (this.lockId) return this._configuredLock();
    const c = this._cachedLocks();
    return c && c.items.length === 1 ? c.items[0] : null;
  }

  /** Admin view (GET /api/admin/hikconnect): masked account, no secret, lock ids for the choice. */
  info() {
    this._reload();
    const st = this._st;
    const now = this.now();
    const lock = this._currentLock();
    const c = this._cachedLocks();
    const view = (i) => ({ id: i.id, deviceName: i.deviceName ?? null, deviceSerial: i.deviceSerial, deviceType: i.deviceType ?? null, channel: i.channel, lockIndex: i.lockIndex });
    return {
      type: 'hikconnect',
      status: this._status(now),
      account: maskAccount(this.account),
      baseUrl: this._base(),
      session: { valid: this._sessionLeft(now) > 0, expiresAt: st.sessionId && Number.isFinite(st.exp) && st.exp > 0 ? st.exp : null },
      lastLoginAt: st.lastLoginAt,
      lastCheckAt: this._lastCheckAt,
      latch: st.latch ? { code: st.latch.code, message: st.latch.message, at: st.latch.at } : null,
      backoffUntil: this._backoffUntil > now ? this._backoffUntil : null,
      lock: lock ? { id: lock.id, deviceName: lock.deviceName ?? null, deviceSerial: lock.deviceSerial, channel: lock.channel, lockIndex: lock.lockIndex } : null,
      locks: c ? c.items.map(view) : [],
      error: this._errorText(true, now),
    };
  }

  /** View-scope state (GET /api/state door): no account, no serials. */
  state() {
    try {
      this._reload();
    } catch { /* never throws */ }
    const now = this.now();
    const lock = this._currentLock();
    return {
      type: 'hikconnect',
      error: this._errorText(false, now),
      hikconnect: { status: this._status(now), lockName: lock ? lock.deviceName ?? null : null },
    };
  }
}

/**
 * The door object for createDoor(): { type, label, open(budget), state(), check({force}), info(),
 * start(), stop(), client }. start() runs one background check() startDelayMs after the start
 * (unless latched); it never blocks.
 */
export function createHikConnectDoor(door = {}, deps = {}) {
  const hc = isObj(door.hikconnect) ? door.hikconnect : {};
  const client = deps.client || new HikConnectClient(hc, deps);
  const L = safeLog(deps.log);
  const startDelayMs = Number.isFinite(deps.startDelayMs) ? deps.startDelayMs : HC_STARTUP_DELAY_MS;
  let timer = null;
  let started = false;
  return {
    type: 'hikconnect',
    label: door.label || null,
    client,
    open: (budget) => client.open(budget),
    check: (opts) => client.check(opts),
    info: () => client.info(),
    state: () => client.state(),
    start() {
      if (started) return;
      started = true;
      client._reload();
      if (!client.configured) return;
      if (client._st.latch) {
        L.warn(`Hik-Connect: logowanie wstrzymane (kod ${client._st.latch.code}) – bez sprawdzenia przy starcie`);
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        // background: honours the ring poller's background back-off and never moves the
        // back-off that open() honours (one login per restart at most, see DESIGN.md §5.8)
        client.check({ background: true }).catch(() => {});
      }, startDelayMs);
      if (typeof timer.unref === 'function') timer.unref();
    },
    stop() {
      clearTimeout(timer);
      timer = null;
      client.abort();
    },
  };
}
