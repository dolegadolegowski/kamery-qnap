// Displays: client apps that are brought to the front on a ring (DESIGN.md §12.4).
//
//   createDisplays(cfg, deps) -> [display]        one per cfg.displays entry (config.js derives the
//                                                 default samsung-tizen display from `tv`)
//   createDisplay(d, deps)    -> display | null
//
// Every display implements { id, type, name, launchOnRing, isOn(), launchApp(ctx), state() };
// isOn() and launchApp() never throw. Optional: `probe()` -> { on, state:'on'|'off'|'unreachable',
// reason? } (the controller prefers it to isOn(): 'off' = the display said it is off, 'unreachable' =
// the probe itself failed), `launchWhenOff` (launch even when not on, android-adb with wakeIfOff)
// and `probeTimeoutMs` (the controller's probe timeout).

import path from 'node:path';
import { SamsungTv } from './samsung-tv.js';
import { AdbDisplay } from './adb-display.js';
import { WebhookDisplay } from './webhook-display.js';
import { safeLog } from './digest.js';
import { redact } from '../log.js';

export { AdbDisplay, WebhookDisplay };

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
export const SAMSUNG_PROBE_RETRY_DELAY_MS = 250;

/**
 * samsung-tizen: wraps the existing SamsungTv (§5.3). probe(): a failed probe (timeout, network
 * error: the REST service of a TV that is on can answer late once) is repeated once after 250 ms;
 * only a TV that answered "not on" counts as off.
 */
export class SamsungTizenDisplay {
  constructor(opts = {}, deps = {}) {
    this.id = opts.id || 'samsung';
    this.name = opts.name || 'Samsung TV';
    this.launchOnRing = opts.launchOnRing !== false;
    this.host = opts.host || null;
    this.appId = opts.appId || 'DomofonApp.Domofon';
    const tokenFile = opts.tokenFile || path.join(deps.configDir || path.resolve('config'), 'state', 'tv-token.txt');
    this.tv = opts.tv || new SamsungTv({ ...opts, appId: this.appId, tokenFile }, deps);
    this.probeRetryDelayMs = Number.isFinite(opts.probeRetryDelayMs) ? opts.probeRetryDelayMs : SAMSUNG_PROBE_RETRY_DELAY_MS;
    this._error = null;
  }

  get type() {
    return 'samsung-tizen';
  }

  /** Two probes and the pause between them, with a margin. */
  get probeTimeoutMs() {
    const one = this.tv && this.tv.timings && Number.isFinite(this.tv.timings.isOnTimeoutMs) ? this.tv.timings.isOnTimeoutMs : 1500;
    return Math.max(5000, one * 2 + this.probeRetryDelayMs + 1000);
  }

  async _probeOnce() {
    if (typeof this.tv.probe === 'function') {
      const p = (await this.tv.probe()) || {};
      return { on: p.on === true, state: p.on === true ? 'on' : p.state === 'off' ? 'off' : 'unreachable', reason: p.reason || null };
    }
    const on = !!(await this.tv.isOn()); // a legacy TV object: false means off
    return { on, state: on ? 'on' : 'off', reason: null };
  }

  async probe() {
    try {
      const first = await this._probeOnce();
      if (first.state !== 'unreachable') return first;
      await sleep(this.probeRetryDelayMs);
      const second = await this._probeOnce();
      if (second.state !== 'unreachable') return second;
      return { ...second, reason: `${first.reason || 'brak odpowiedzi'}; ponowna próba: ${second.reason || 'brak odpowiedzi'}` };
    } catch (err) {
      return { on: false, state: 'unreachable', reason: redact((err && err.message) || String(err)) };
    }
  }

  async isOn() {
    try {
      return (await this.probe()).on;
    } catch {
      return false;
    }
  }

  async launchApp() {
    try {
      const r = (await this.tv.launchApp()) || {};
      this._error = r.ok ? null : redact(String(r.error || r.code || 'nie udało się uruchomić aplikacji'));
      return r;
    } catch (err) {
      this._error = redact((err && err.message) || String(err));
      return { ok: false, method: null, ms: 0, code: (err && err.code) || 'ERROR', error: this._error };
    }
  }

  state() {
    return { type: 'samsung-tizen', id: this.id, host: this.host, appId: this.appId, error: this._error };
  }
}

export function createDisplay(d, deps = {}) {
  if (!d || typeof d !== 'object') return null;
  switch (d.type) {
    case 'samsung-tizen':
      return new SamsungTizenDisplay(d, deps);
    case 'android-adb':
      return new AdbDisplay(d, deps);
    case 'webhook':
      return new WebhookDisplay(d, deps);
    default:
      safeLog(deps.log).warn(`Nieznany typ wyświetlacza: ${d.type}`);
      return null;
  }
}

export function createDisplays(cfg, deps = {}) {
  const L = safeLog(deps.log);
  const out = [];
  for (const d of (cfg && Array.isArray(cfg.displays) ? cfg.displays : []).filter(Boolean)) {
    try {
      const x = createDisplay(d, deps);
      if (x) out.push(x);
    } catch (err) {
      L.error(`wyświetlacz ${d.id || d.type}: nie można utworzyć (${redact(err.message)}) – pominięty`);
    }
  }
  return out;
}
