// "Display" that is an HTTP call (DESIGN.md §12.4, type "webhook"), for example a Home Assistant
// automation that wakes a Google TV and casts to it.
//
//   new WebhookDisplay({ id, name, launchOnRing, method, url, headers, body, timeoutMs, expectStatus }, { log })
//     isOn()          -> true (the receiver decides)
//     launchApp(ctx)  -> { ok, method:'webhook', ms, status? , error?, code? }, never throws
//     state()         -> { type:'webhook', id, error }
//
// The request is sent through runHttpAction exactly as configured (default timeout 5 s). URLs are
// never put into state() or the log, because they may carry keys.

import { runHttpAction } from './http-action.js';
import { safeLog } from './digest.js';
import { redact } from '../log.js';

export class WebhookDisplay {
  constructor(opts = {}, { log } = {}) {
    this.id = opts.id || 'webhook';
    this.name = opts.name || 'Webhook';
    this.launchOnRing = opts.launchOnRing !== false;
    this.action = {
      method: opts.method || 'POST',
      url: opts.url,
      headers: opts.headers || {},
      body: opts.body ?? '',
      timeoutMs: Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : 5000,
      expectStatus: opts.expectStatus,
      auth: opts.auth,
      username: opts.username,
      password: opts.password,
    };
    this.log = safeLog(log);
    this._error = null;
  }

  get type() {
    return 'webhook';
  }

  async isOn() {
    return true;
  }

  async launchApp() {
    const t0 = Date.now();
    try {
      const r = await runHttpAction(this.action);
      this._error = null;
      return { ok: true, method: 'webhook', ms: Date.now() - t0, status: r.status };
    } catch (err) {
      this._error = redact((err && err.message) || String(err));
      this.log.warn(`${this.name} (webhook): ${this._error}`);
      return { ok: false, method: 'webhook', ms: Date.now() - t0, code: (err && err.code) || 'HTTP', error: this._error };
    }
  }

  state() {
    return { type: 'webhook', id: this.id, error: this._error };
  }
}
