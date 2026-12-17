// Gate control through the homebridge-config-ui-x REST API (accessory control needs Homebridge
// insecure mode). Contract: DESIGN.md §5.4.
//
//   new HomebridgeUiGate({ url, username, password, otp, accessory, mode, timeoutMs?, loginBackoffMs? }, { log })
//     open(opts?) / close(opts?) / toggle(opts?)
//                 -> { ok:true, action:'open'|'close'|'cycle', sent:{characteristicType, value}, previous? }
//                 opts: optional command budget { signal, deadline } from the controller.
//     getState()  -> 'open'|'closed'|'opening'|'closing'|'stopped'|'unknown'   (never throws)
//     describe()  -> string[] accessory names (for the CLI)
//     listAccessories() -> [{ name, type, humanType, uniqueId, state }]       (extra, for the CLI)
//     state()     -> { type:'homebridge-ui', accessory, resolved, kind, error }   kind: 'garage'|'switch'|null
//
// API used: POST /api/auth/login {username,password,otp?} -> {access_token, expires_in};
//   GET /api/accessories (Bearer); GET/PUT /api/accessories/<uniqueId> {characteristicType, value}.
// One login at a time (mutex); after a 401 we log in again once, then fail with AUTH.
// Login lockout protection: config-ui-x throttles failed logins per user and IP. After a rejected
// login (401/403/412) or a throttle answer (429) the automatic state refresh (getState(), polled by
// the controller every 10 s while anybody watches) makes NO further login attempts: it returns
// 'unknown' without a request until the back-off (15 min, 30 min, then 1 h) has passed. An explicit
// command (open/close/toggle, i.e. a user pressing a button) may still try one login.
//
// Shared HomeKit helpers and the mode logic are exported from here and reused by gate-hap.js:
//   HK, hkShort(type), hkTypeIs(type, short), doorStateName(v), decideToggle(state, lastSent),
//   GATE_MODES, NO_ACCESSORIES_HINT.
//
// Mode semantics (DESIGN.md §5.4):
//   toggle : GarageDoorOpener -> TargetDoorState (0 open, 1 close), toggle by CurrentDoorState;
//            a Switch accessory -> On=true for every command.
//   garage : only a GarageDoorOpener is accepted; TargetDoorState as above.
//   switch : only a Switch (or another service with On) is accepted; `toggle` sets On=true (one
//            cycle), state is 'unknown'. open/close are refused with NOT_SUPPORTED and nothing is
//            sent: a cycle cannot know the direction, so "close" could open a closed gate. The same
//            holds for the toggle-mode fallback to a Switch.
// Error codes: CONFIG, AUTH, AUTH_BLOCKED, NOT_FOUND, NOT_SUPPORTED, NO_ACCESSORIES, HTTP, TIMEOUT, NET, ABORTED.

import { httpRequest, makeError, safeLog } from './digest.js';

export const HK = Object.freeze({
  service: Object.freeze({ AccessoryInformation: '3E', GarageDoorOpener: '41', Switch: '49', Outlet: '47', Lightbulb: '43' }),
  char: Object.freeze({ CurrentDoorState: 'E', TargetDoorState: '32', Name: '23', On: '25' }),
});
const HK_BASE_SUFFIX = '-0000-1000-8000-0026BB765291';
const NAME_TO_SHORT = {
  accessoryinformation: '3E',
  garagedooropener: '41',
  switch: '49',
  outlet: '47',
  lightbulb: '43',
  currentdoorstate: 'E',
  targetdoorstate: '32',
  name: '23',
  on: '25',
};

export const GATE_MODES = Object.freeze(['toggle', 'garage', 'switch']);
export const DOOR_STATE_NAMES = Object.freeze(['open', 'closed', 'opening', 'closing', 'stopped']);
export const NO_ACCESSORIES_HINT = 'Włącz w Homebridge tryb insecure (sterowanie akcesoriami)';
export const SWITCH_ONLY_TOGGLE_MSG = 'brama w trybie przełącznika – tylko toggle';
export const HB_LOGIN_FAILED_MSG = 'Błędny login lub hasło Homebridge – sprawdź konfigurację';
export const HB_LOGIN_THROTTLED_MSG = 'Homebridge blokuje logowanie po nieudanych próbach – odczekaj i sprawdź hasło';
export const LOGIN_BACKOFF_MS = Object.freeze([15 * 60000, 30 * 60000, 60 * 60000]);

/** The error a Switch-driven gate gives for open/close (direction unknown, nothing is sent). */
export function switchOnlyToggleError() {
  return makeError('NOT_SUPPORTED', SWITCH_ONLY_TOGGLE_MSG);
}

/**
 * Normalise a HomeKit type to its short uppercase form: "41", "0000041", the full UUID
 * "00000041-0000-1000-8000-0026BB765291" (any case) and config-ui-x names such as
 * "GarageDoorOpener" all become "41". Returns null for anything else.
 */
export function hkShort(type) {
  if (type === undefined || type === null) return null;
  const s = String(type).trim();
  if (!s) return null;
  const full = /^([0-9a-f]{8})(-0000-1000-8000-0026bb765291)$/i.exec(s);
  if (full) return full[1].replace(/^0+(?=.)/, '').toUpperCase();
  if (/^[0-9a-f]{1,8}$/i.test(s)) return s.replace(/^0+(?=.)/, '').toUpperCase();
  const byName = NAME_TO_SHORT[s.replace(/[\s_-]/g, '').toLowerCase()];
  return byName || null;
}

export function hkTypeIs(type, short) {
  const a = hkShort(type);
  return a !== null && a === String(short).toUpperCase();
}

export function hkFullUuid(short) {
  return String(short).toUpperCase().padStart(8, '0') + HK_BASE_SUFFIX;
}

export function doorStateName(v) {
  if (v === undefined || v === null || v === '') return 'unknown';
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n < DOOR_STATE_NAMES.length ? DOOR_STATE_NAMES[n] : 'unknown';
}

/** Toggle decision: closed/closing -> open; open/opening/stopped -> close; unknown -> opposite of last. */
export function decideToggle(state, lastSent) {
  if (state === 'closed' || state === 'closing') return 'open';
  if (state === 'open' || state === 'opening' || state === 'stopped') return 'close';
  if (lastSent === 'open') return 'close';
  return 'open';
}

export function normalizeMode(mode) {
  const m = mode === undefined || mode === null || mode === '' ? 'toggle' : String(mode).toLowerCase();
  return GATE_MODES.includes(m) ? m : null;
}

const lc = (s) => (s === undefined || s === null ? '' : String(s).trim().toLowerCase());

function parseJson(buf) {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

// --- config-ui-x service helpers -------------------------------------------------------------

function svcIs(svc, short) {
  if (!svc || typeof svc !== 'object') return false;
  return hkTypeIs(svc.type, short) || hkTypeIs(svc.uuid, short) || hkTypeIs(svc.humanType, short);
}

function svcChars(svc) {
  return Array.isArray(svc && svc.serviceCharacteristics) ? svc.serviceCharacteristics : [];
}

function svcHasChar(svc, short) {
  if (svc && svc.values && typeof svc.values === 'object') {
    for (const k of Object.keys(svc.values)) if (hkTypeIs(k, short)) return true;
  }
  return svcChars(svc).some((c) => hkTypeIs(c.type, short) || hkTypeIs(c.uuid, short));
}

function svcValue(svc, name, short) {
  if (svc && svc.values && typeof svc.values === 'object' && svc.values[name] !== undefined) return svc.values[name];
  const c = svcChars(svc).find((x) => hkTypeIs(x.type, short) || hkTypeIs(x.uuid, short));
  return c ? c.value : undefined;
}

function svcDisplayName(svc) {
  return (svc && (svc.serviceName || (svc.accessoryInformation && svc.accessoryInformation.Name))) || null;
}

/** Shared candidate selection by mode: GarageDoorOpener first, then Switch, then any On service. */
export function pickByMode(cands, mode, { isGarage, isSwitch, hasOn }) {
  if (mode === 'garage') return cands.find(isGarage) || null;
  if (mode === 'switch') return cands.find(isSwitch) || cands.find(hasOn) || null;
  return cands.find(isGarage) || cands.find(isSwitch) || cands.find(hasOn) || null;
}

export function notFoundError(accessory, names, mode) {
  const list = names.length ? names.join(', ') : '(brak)';
  const kind = mode === 'garage' ? ' typu brama garażowa' : mode === 'switch' ? ' typu przełącznik' : '';
  return makeError('NOT_FOUND', `Nie znaleziono akcesorium „${accessory}”${kind}. Dostępne akcesoria: ${list}`, { names });
}

export class HomebridgeUiGate {
  constructor(opts = {}, { log } = {}) {
    this.opts = {
      url: String(opts.url || '').replace(/\/+$/, ''),
      username: opts.username || '',
      password: opts.password ?? '',
      otp: opts.otp ?? null,
      accessory: opts.accessory ?? '',
      timeoutMs: opts.timeoutMs || 5000,
    };
    this.loginBackoffMs = Array.isArray(opts.loginBackoffMs) && opts.loginBackoffMs.length ? opts.loginBackoffMs.slice() : LOGIN_BACKOFF_MS.slice();
    this.mode = normalizeMode(opts.mode);
    this.log = safeLog(log);
    this._loginBlock = null; // { failures, until, message } after a rejected / throttled login
    this._token = null;
    this._tokenExp = 0;
    this._loginP = null;
    this._svc = null;
    this._lastSent = null;
    this._error = null;
    this._configError = null;
    if (!this.mode) this._configError = `Nieznany tryb bramy: ${opts.mode}`;
    else if (!this.opts.url) this._configError = 'Brak adresu Homebridge (gate.homebridgeUi.url)';
    else if (!String(this.opts.accessory).trim()) this._configError = 'Brak nazwy akcesorium bramy (gate.homebridgeUi.accessory)';
    if (this._configError) this._error = this._configError;
  }

  get type() {
    return 'homebridge-ui';
  }

  state() {
    const error = this._loginBlock ? this._loginBlock.message : this._error;
    return { type: 'homebridge-ui', accessory: this.opts.accessory || null, resolved: !!this._svc, kind: this._svc ? this._svc.kind : null, error };
  }

  /** Remaining login back-off in ms (0 = a login may be tried). */
  loginBlockedForMs() {
    return this._loginBlock ? Math.max(0, this._loginBlock.until - Date.now()) : 0;
  }

  _checkConfig() {
    if (this._configError) throw makeError('CONFIG', this._configError);
  }

  _blockLogin(status) {
    const failures = (this._loginBlock ? this._loginBlock.failures : 0) + 1;
    const wait = this.loginBackoffMs[Math.min(failures - 1, this.loginBackoffMs.length - 1)];
    const message = status === 429 ? HB_LOGIN_THROTTLED_MSG : HB_LOGIN_FAILED_MSG;
    this._loginBlock = { failures, until: Date.now() + wait, message };
    this.log.error(`Homebridge: ${message} (HTTP ${status}) – automatyczne odświeżanie stanu bez logowania przez ${Math.round(wait / 60000)} min`);
  }

  /**
   * auto: a background call (state refresh). While the login back-off runs it must not log in:
   * AUTH_BLOCKED is thrown without a request. Explicit commands (auto false) may try once.
   */
  async _login({ auto = false, signal, deadline } = {}) {
    if (auto && this.loginBlockedForMs() > 0) throw makeError('AUTH_BLOCKED', this._loginBlock.message);
    if (this._loginP) return this._loginP;
    this._loginP = (async () => {
      const body = { username: this.opts.username, password: this.opts.password };
      if (this.opts.otp) body.otp = String(this.opts.otp);
      const r = await httpRequest({
        method: 'POST',
        url: `${this.opts.url}/api/auth/login`,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        timeoutMs: this.opts.timeoutMs,
        signal,
        deadline,
      });
      const j = parseJson(r.body);
      if (r.status >= 200 && r.status < 300 && j && j.access_token) {
        this._token = String(j.access_token);
        const ttl = Number(j.expires_in) > 0 ? Number(j.expires_in) : 3600;
        this._tokenExp = Date.now() + Math.max(30, ttl - 60) * 1000;
        if (this._loginBlock) this.log.info('Homebridge: logowanie znowu działa');
        this._loginBlock = null;
        return this._token;
      }
      this._token = null;
      if (r.status === 401 || r.status === 403 || r.status === 412 || r.status === 429) {
        this._blockLogin(r.status);
        const msg = r.status === 429 ? `Homebridge: ${HB_LOGIN_THROTTLED_MSG} (HTTP 429)` : 'Homebridge: błędny login, hasło lub kod OTP';
        throw makeError('AUTH', msg, { status: r.status });
      }
      throw makeError('HTTP', `Homebridge: logowanie nieudane (HTTP ${r.status})`, { status: r.status });
    })();
    try {
      return await this._loginP;
    } finally {
      this._loginP = null;
    }
  }

  /** opts: { auto, signal, deadline, actuate } (see _login and digest.js budgetTimeout). */
  async _api(method, p, body, opts = {}) {
    const { auto = false, signal, deadline, actuate = false } = opts;
    let relogged = false;
    for (;;) {
      if (!this._token || Date.now() >= this._tokenExp) await this._login({ auto, signal, deadline });
      const tokenUsed = this._token;
      const r = await httpRequest({
        method,
        url: this.opts.url + p,
        headers: {
          Authorization: `Bearer ${tokenUsed}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        timeoutMs: this.opts.timeoutMs,
        signal,
        deadline,
        actuate,
      });
      if (r.status === 401) {
        if (relogged) throw makeError('AUTH', 'Homebridge: odmowa dostępu po ponownym zalogowaniu (HTTP 401)', { status: 401 });
        relogged = true;
        if (this._token === tokenUsed) this._token = null; // another caller may have re-logged already
        this.log.info('Homebridge: token wygasł – ponowne logowanie');
        continue;
      }
      return { status: r.status, json: parseJson(r.body) };
    }
  }

  async _accessories(opts = {}) {
    const r = await this._api('GET', '/api/accessories', undefined, opts);
    if (r.status >= 400 || !Array.isArray(r.json) || r.json.length === 0) {
      const why = r.status >= 400 ? ` (HTTP ${r.status})` : '';
      throw makeError('NO_ACCESSORIES', `Homebridge nie zwrócił akcesoriów${why}. ${NO_ACCESSORIES_HINT}`, { status: r.status });
    }
    return r.json;
  }

  async _resolve(force = false, opts = {}) {
    this._checkConfig();
    if (this._svc && !force) return this._svc;
    this._svc = null;
    const list = await this._accessories(opts);
    const want = lc(this.opts.accessory);
    let cands = list.filter((s) => lc(s && s.uniqueId) === want);
    if (!cands.length) cands = list.filter((s) => lc(s && s.serviceName) === want);
    if (!cands.length) cands = list.filter((s) => lc(s && s.accessoryInformation && s.accessoryInformation.Name) === want);
    const isGarage = (s) => svcIs(s, HK.service.GarageDoorOpener);
    const isSwitch = (s) => svcIs(s, HK.service.Switch);
    const hasOn = (s) => !isGarage(s) && svcHasChar(s, HK.char.On);
    const pick = pickByMode(cands, this.mode, { isGarage, isSwitch, hasOn });
    if (!pick || !pick.uniqueId) {
      const names = [...new Set(list.map(svcDisplayName).filter(Boolean))];
      throw notFoundError(this.opts.accessory, names, this.mode);
    }
    this._svc = {
      uniqueId: String(pick.uniqueId),
      kind: isGarage(pick) ? 'garage' : 'switch',
      name: svcDisplayName(pick),
    };
    this.log.info(`Homebridge: brama = „${this._svc.name}” (${this._svc.kind})`);
    return this._svc;
  }

  async _track(fn) {
    try {
      const r = await fn();
      this._error = null;
      return r;
    } catch (err) {
      this._error = (err && err.message) || String(err);
      throw err;
    }
  }

  async _getService(svc, opts = {}) {
    let r = await this._api('GET', `/api/accessories/${encodeURIComponent(svc.uniqueId)}`, undefined, opts);
    if (r.status === 404) {
      svc = await this._resolve(true, opts);
      r = await this._api('GET', `/api/accessories/${encodeURIComponent(svc.uniqueId)}`, undefined, opts);
    }
    if (r.status >= 400 || !r.json) throw makeError('HTTP', `Homebridge: odczyt stanu bramy nieudany (HTTP ${r.status})`, { status: r.status });
    return r.json;
  }

  async _readState(opts = {}) {
    const svc = await this._resolve(false, opts);
    if (this.mode === 'switch' || svc.kind === 'switch') return 'unknown';
    const s = await this._getService(svc, opts);
    return doorStateName(svcValue(s, 'CurrentDoorState', HK.char.CurrentDoorState));
  }

  /** action: 'open' | 'close' | 'cycle' (cycle = Switch On=true, toggle only). */
  async _send(action, opts = {}) {
    let svc = await this._resolve(false, opts);
    if (svc.kind === 'switch' && action !== 'cycle') throw switchOnlyToggleError();
    const body =
      svc.kind === 'switch'
        ? { characteristicType: 'On', value: true }
        : { characteristicType: 'TargetDoorState', value: action === 'close' ? 1 : 0 };
    const sentAction = svc.kind === 'switch' ? 'cycle' : action;
    const put = { ...opts, actuate: true };
    let r = await this._api('PUT', `/api/accessories/${encodeURIComponent(svc.uniqueId)}`, body, put);
    if (r.status === 404) {
      svc = await this._resolve(true, opts);
      if (svc.kind === 'switch' && action !== 'cycle') throw switchOnlyToggleError();
      r = await this._api('PUT', `/api/accessories/${encodeURIComponent(svc.uniqueId)}`, body, put);
    }
    if (r.status >= 400) {
      const msg = r.json && r.json.message ? `: ${r.json.message}` : '';
      throw makeError('HTTP', `Homebridge odrzucił polecenie (HTTP ${r.status})${msg}`, { status: r.status });
    }
    if (sentAction !== 'cycle') this._lastSent = sentAction;
    this.log.info(`Homebridge: brama ← ${body.characteristicType}=${body.value}`);
    return { ok: true, action: sentAction, sent: body };
  }

  open(opts = {}) {
    return this._track(() => this._send('open', opts));
  }

  close(opts = {}) {
    return this._track(() => this._send('close', opts));
  }

  toggle(opts = {}) {
    return this._track(async () => {
      const svc = await this._resolve(false, opts);
      if (this.mode === 'switch' || svc.kind === 'switch') return this._send('cycle', opts);
      const previous = await this._readState(opts);
      const r = await this._send(decideToggle(previous, this._lastSent), opts);
      return { ...r, previous };
    });
  }

  async getState() {
    if (this.mode === 'switch') return 'unknown';
    if (!this._token && this.loginBlockedForMs() > 0) return 'unknown'; // no request at all
    try {
      return await this._track(() => this._readState({ auto: true }));
    } catch (err) {
      if (err && err.code === 'AUTH_BLOCKED') return 'unknown';
      this.log.warn(`Homebridge: stan bramy nieznany: ${err.message}`);
      return 'unknown';
    }
  }

  async listAccessories() {
    this._checkConfig();
    const list = await this._accessories();
    return list.map((s) => ({
      name: svcDisplayName(s),
      type: s.type ?? null,
      humanType: s.humanType ?? null,
      uniqueId: s.uniqueId ?? null,
      state: svcIs(s, HK.service.GarageDoorOpener)
        ? doorStateName(svcValue(s, 'CurrentDoorState', HK.char.CurrentDoorState))
        : svcHasChar(s, HK.char.On)
          ? (svcValue(s, 'On', HK.char.On) ? 'on' : 'off')
          : null,
    }));
  }

  async describe() {
    const list = await this.listAccessories();
    return [...new Set(list.map((x) => x.name).filter(Boolean))];
  }
}
