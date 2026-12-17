// Gate control straight through a Homebridge (child) bridge HAP server in insecure mode.
// Contract: DESIGN.md §5.4.
//
//   new HapInsecureGate({ host, port, pin, accessory, mode, timeoutMs? }, { log })
//     open(opts?) / close(opts?) / toggle(opts?) -> { ok:true, action:'open'|'close'|'cycle', sent:{aid, iid, value}, previous? }
//                 opts: optional command budget { signal, deadline } from the controller.
//                 A Switch accessory accepts only toggle (one On=true cycle); open/close -> NOT_SUPPORTED.
//     getState()  -> 'open'|'closed'|'opening'|'closing'|'stopped'|'unknown'   (never throws)
//     describe()  -> string[] service/accessory names
//     state()     -> { type:'hap', accessory, resolved, kind, error }
//
// HAP (insecure) endpoints, always with the header "Authorization: <pin>":
//   GET  /accessories                -> {accessories:[{aid, services:[{type, iid, characteristics:[{type, iid, value, perms}]}]}]}
//   PUT  /characteristics            {"characteristics":[{"aid":A,"iid":I,"value":V}]} -> 204, or 207 with per-item status
//   GET  /characteristics?id=A.I     -> {characteristics:[{aid, iid, value}]}
// The service is found by its Name characteristic (23); a match on the accessory's
// AccessoryInformation Name selects the accessory and then its GarageDoorOpener (preferred) or Switch.
// HTTP 470/401 (or HAP status -70401/-70411) -> code AUTH.
// Error codes: CONFIG, AUTH, NOT_FOUND, NOT_SUPPORTED, NO_ACCESSORIES, DEVICE, HTTP, TIMEOUT, NET, ABORTED.

import { httpRequest, makeError, safeLog } from './digest.js';
import {
  HK,
  hkTypeIs,
  doorStateName,
  decideToggle,
  normalizeMode,
  pickByMode,
  notFoundError,
  switchOnlyToggleError,
} from './gate-homebridge-ui.js';

export const HAP_AUTH_HINT = 'zły PIN albo Homebridge bez trybu insecure';
const HAP_AUTH_STATUSES = new Set([-70401, -70411]);
const HAP_NOT_FOUND = -70409;

const lc = (s) => (s === undefined || s === null ? '' : String(s).trim().toLowerCase());

function parseJson(buf) {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return null;
  }
}

function chars(svc) {
  return Array.isArray(svc && svc.characteristics) ? svc.characteristics : [];
}

function findChar(svc, short) {
  return chars(svc).find((c) => hkTypeIs(c.type, short)) || null;
}

function nameOf(svc) {
  const c = findChar(svc, HK.char.Name);
  return c && c.value !== undefined && c.value !== null && String(c.value).trim() ? String(c.value) : null;
}

function hapStatusError(status, what) {
  if (HAP_AUTH_STATUSES.has(Number(status))) {
    return makeError('AUTH', `Mostek HAP odmówił dostępu – ${HAP_AUTH_HINT}`, { hapStatus: status });
  }
  return makeError('DEVICE', `Mostek HAP: ${what} nieudany (status ${status})`, { hapStatus: status });
}

export class HapInsecureGate {
  constructor(opts = {}, { log } = {}) {
    this.opts = {
      host: opts.host || '',
      port: Number(opts.port) || 0,
      pin: opts.pin === undefined || opts.pin === null ? '' : String(opts.pin),
      accessory: opts.accessory ?? '',
      timeoutMs: opts.timeoutMs || 5000,
    };
    this.mode = normalizeMode(opts.mode);
    this.log = safeLog(log);
    this._svc = null;
    this._lastSent = null;
    this._error = null;
    this._configError = null;
    if (!this.mode) this._configError = `Nieznany tryb bramy: ${opts.mode}`;
    else if (!this.opts.host || !this.opts.port) this._configError = 'Brak hosta lub portu mostka HAP (gate.hap.host / gate.hap.port)';
    else if (!String(this.opts.accessory).trim()) this._configError = 'Brak nazwy akcesorium bramy (gate.hap.accessory)';
    if (this._configError) this._error = this._configError;
  }

  get type() {
    return 'hap';
  }

  state() {
    return { type: 'hap', accessory: this.opts.accessory || null, resolved: !!this._svc, kind: this._svc ? this._svc.kind : null, error: this._error };
  }

  _base() {
    const h = String(this.opts.host);
    const host = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
    return `http://${host}:${this.opts.port}`;
  }

  /** opts: { signal, deadline, actuate } command budget (digest.js budgetTimeout). */
  async _req(method, p, body, { signal, deadline, actuate = false } = {}) {
    if (this._configError) throw makeError('CONFIG', this._configError);
    const r = await httpRequest({
      method,
      url: this._base() + p,
      headers: {
        Authorization: this.opts.pin,
        Accept: 'application/hap+json, application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/hap+json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      timeoutMs: this.opts.timeoutMs,
      signal,
      deadline,
      actuate,
    });
    if (r.status === 470 || r.status === 401) {
      throw makeError('AUTH', `Mostek HAP odmówił dostępu (HTTP ${r.status}) – ${HAP_AUTH_HINT}`, { status: r.status });
    }
    return { status: r.status, json: parseJson(r.body) };
  }

  async _accessories(opts = {}) {
    const r = await this._req('GET', '/accessories', undefined, opts);
    if (r.status >= 400) throw makeError('HTTP', `Mostek HAP: odczyt akcesoriów nieudany (HTTP ${r.status})`, { status: r.status });
    const list = r.json && Array.isArray(r.json.accessories) ? r.json.accessories : null;
    if (!list || !list.length) {
      throw makeError('NO_ACCESSORIES', `Mostek HAP nie zwrócił akcesoriów – ${HAP_AUTH_HINT}`, { status: r.status });
    }
    return list;
  }

  async _resolve(force = false, opts = {}) {
    if (this._configError) throw makeError('CONFIG', this._configError);
    if (this._svc && !force) return this._svc;
    this._svc = null;
    const list = await this._accessories(opts);
    const want = lc(this.opts.accessory);
    const cands = [];
    const names = [];
    for (const acc of list) {
      const services = Array.isArray(acc && acc.services) ? acc.services : [];
      let accMatched = false;
      for (const svc of services) {
        const n = nameOf(svc);
        if (n) names.push(n);
        if (n && lc(n) === want) {
          if (hkTypeIs(svc.type, HK.service.AccessoryInformation)) accMatched = true;
          else cands.push({ aid: acc.aid, svc });
        }
      }
      if (accMatched) {
        for (const svc of services) {
          if (!hkTypeIs(svc.type, HK.service.AccessoryInformation)) cands.push({ aid: acc.aid, svc });
        }
      }
    }
    const isGarage = (c) => hkTypeIs(c.svc.type, HK.service.GarageDoorOpener);
    const isSwitch = (c) => hkTypeIs(c.svc.type, HK.service.Switch);
    const hasOn = (c) => !isGarage(c) && !!findChar(c.svc, HK.char.On);
    const pick = pickByMode(cands, this.mode, { isGarage, isSwitch, hasOn });
    if (!pick) throw notFoundError(this.opts.accessory, [...new Set(names)], this.mode);
    const garage = isGarage(pick);
    const cur = findChar(pick.svc, HK.char.CurrentDoorState);
    const tgt = findChar(pick.svc, HK.char.TargetDoorState);
    const on = findChar(pick.svc, HK.char.On);
    if (garage && !tgt) throw makeError('NOT_FOUND', 'Akcesorium bramy nie ma charakterystyki TargetDoorState');
    if (!garage && !on) throw makeError('NOT_FOUND', 'Akcesorium bramy nie ma charakterystyki On');
    this._svc = {
      aid: Number(pick.aid),
      kind: garage ? 'garage' : 'switch',
      name: nameOf(pick.svc) || this.opts.accessory,
      iid: {
        current: cur ? Number(cur.iid) : null,
        target: tgt ? Number(tgt.iid) : null,
        on: on ? Number(on.iid) : null,
      },
    };
    this.log.info(`HAP: brama = „${this._svc.name}” aid=${this._svc.aid} (${this._svc.kind})`);
    return this._svc;
  }

  async _write(aid, iid, value, opts = {}) {
    const body = { characteristics: [{ aid, iid, value }] };
    const r = await this._req('PUT', '/characteristics', body, { ...opts, actuate: true });
    if (r.status === 204) return body.characteristics[0];
    if (r.status === 207 || r.status === 200) {
      const items = r.json && Array.isArray(r.json.characteristics) ? r.json.characteristics : [];
      const bad = items.find((c) => c && c.status !== undefined && Number(c.status) !== 0);
      if (bad) throw hapStatusError(bad.status, 'zapis');
      return body.characteristics[0];
    }
    throw makeError('HTTP', `Mostek HAP: zapis nieudany (HTTP ${r.status})`, { status: r.status });
  }

  async _read(aid, iid, opts = {}) {
    const r = await this._req('GET', `/characteristics?id=${aid}.${iid}`, undefined, opts);
    const items = r.json && Array.isArray(r.json.characteristics) ? r.json.characteristics : [];
    const item = items.find((c) => Number(c.aid) === aid && Number(c.iid) === iid) || items[0];
    if (item && item.status !== undefined && Number(item.status) !== 0) throw hapStatusError(item.status, 'odczyt');
    if (r.status >= 400 || !item) throw makeError('HTTP', `Mostek HAP: odczyt nieudany (HTTP ${r.status})`, { status: r.status });
    return item.value;
  }

  async _withStaleRetry(fn, opts = {}) {
    try {
      return await fn(await this._resolve(false, opts));
    } catch (err) {
      if (err && err.hapStatus === HAP_NOT_FOUND) {
        // aid/iid changed (bridge restarted with a new layout): resolve again once.
        return fn(await this._resolve(true, opts));
      }
      throw err;
    }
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

  async _readState(opts = {}) {
    return this._withStaleRetry(async (svc) => {
      if (this.mode === 'switch' || svc.kind === 'switch' || svc.iid.current === null) return 'unknown';
      return doorStateName(await this._read(svc.aid, svc.iid.current, opts));
    }, opts);
  }

  /** action: 'open' | 'close' | 'cycle' (cycle = Switch On=true, toggle only). */
  async _send(action, opts = {}) {
    return this._withStaleRetry(async (svc) => {
      if (svc.kind === 'switch') {
        if (action !== 'cycle') throw switchOnlyToggleError();
        const sent = await this._write(svc.aid, svc.iid.on, true, opts);
        this.log.info('HAP: brama ← On=true');
        return { ok: true, action: 'cycle', sent };
      }
      const value = action === 'close' ? 1 : 0;
      const sent = await this._write(svc.aid, svc.iid.target, value, opts);
      this._lastSent = action;
      this.log.info(`HAP: brama ← TargetDoorState=${value}`);
      return { ok: true, action, sent };
    }, opts);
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
    try {
      return await this._track(() => this._readState());
    } catch (err) {
      this.log.warn(`HAP: stan bramy nieznany: ${err.message}`);
      return 'unknown';
    }
  }

  async describe() {
    const list = await this._accessories();
    const names = [];
    for (const acc of list) {
      for (const svc of Array.isArray(acc && acc.services) ? acc.services : []) {
        const n = nameOf(svc);
        if (n) names.push(n);
      }
    }
    return [...new Set(names)];
  }
}
