// Samsung Tizen TV (2016+) control: power probe, app visibility and app launch.
// Contract: DESIGN.md §5.3.
//
//   new SamsungTv({ host, appId, wsFallback, wsName, tokenFile, restPort=8001, wsPort=8002,
//                   wsScheme='wss', timings? }, { log })
//     probe()         -> { on, state:'on'|'off'|'unreachable', reason? }, never throws
//                        (GET http://host:8001/api/v2/, 1500 ms): 'off' only when the TV ANSWERED
//                        with a PowerState other than "on" (standby); a timeout, a network error or
//                        a non-200 answer is 'unreachable' (the probe failed, the TV may be on)
//     isOn()          -> boolean (probe().on), never throws
//     isAppVisible()  -> boolean, never throws
//     launchApp()     -> { ok, method:'rest'|'rest-retry'|'ws', ms, visible, error?, code? }, never throws
//
// launchApp(): REST POST /api/v2/applications/<appId> with "{}", poll visibility every 300 ms for
// up to 6 s, repeat the POST once after 3 s; then (wsFallback) the remote-control WebSocket on 8002:
// wait for ms.channel.connect, store data.token in tokenFile (mode 0600), send ed.apps.launch.
// ms.channel.unauthorized -> code TV_UNAUTHORIZED.
//
// `wsScheme` and `timings` are optional extras so tests can use plain ws:// and short waits.
// The token is never logged; logged URLs are redacted.

import fs from 'node:fs';
import path from 'node:path';
import { httpRequest, safeLog, redactUrl } from './digest.js';
import { connectWs } from './ws-client.js';

export const TV_UNAUTHORIZED_MSG = 'Telewizor wymaga zezwolenia – naciśnij Zezwól na ekranie TV';

export const DEFAULT_TV_TIMINGS = Object.freeze({
  isOnTimeoutMs: 1500,
  requestTimeoutMs: 1500,
  pollMs: 300,
  visibleTimeoutMs: 6000,
  retryAfterMs: 3000,
  wsHandshakeTimeoutMs: 5000,
  wsConnectTimeoutMs: 20000, // time for the user to press "Zezwól" on the TV
  wsReplyTimeoutMs: 1500,
  wsVisibleTimeoutMs: 4000,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function parseJson(buf) {
  try {
    return JSON.parse(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf));
  } catch {
    return null;
  }
}

export class SamsungTv {
  constructor(opts = {}, { log } = {}) {
    this.host = opts.host || '';
    this.appId = opts.appId || '';
    this.wsFallback = !!opts.wsFallback;
    this.wsName = opts.wsName || 'Domofon';
    this.tokenFile = opts.tokenFile || null;
    this.restPort = opts.restPort || 8001;
    this.wsPort = opts.wsPort || 8002;
    this.wsScheme = opts.wsScheme === 'ws' ? 'ws' : 'wss';
    this.timings = { ...DEFAULT_TV_TIMINGS, ...(opts.timings || {}) };
    this.log = safeLog(log);
    this._registerSecret = log && typeof log.registerSecret === 'function' ? (s) => log.registerSecret(s) : null;
  }

  _hostForUrl() {
    const h = String(this.host);
    return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
  }

  _restUrl(p) {
    return `http://${this._hostForUrl()}:${this.restPort}${p}`;
  }

  _appPath() {
    return `/api/v2/applications/${encodeURIComponent(this.appId)}`;
  }

  async probe() {
    if (!this.host) return { on: false, state: 'unreachable', reason: 'brak adresu telewizora' };
    try {
      const r = await httpRequest({ method: 'GET', url: this._restUrl('/api/v2/'), timeoutMs: this.timings.isOnTimeoutMs });
      if (r.status !== 200) return { on: false, state: 'unreachable', reason: `HTTP ${r.status}` };
      const j = parseJson(r.body);
      const ps = j && j.device ? j.device.PowerState : undefined;
      if (ps !== undefined && ps !== null) {
        if (String(ps).toLowerCase() === 'on') return { on: true, state: 'on' };
        return { on: false, state: 'off', reason: `PowerState=${String(ps).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20)}` };
      }
      return { on: true, state: 'on' };
    } catch (err) {
      const reason =
        err && err.code === 'TIMEOUT'
          ? `brak odpowiedzi w ciągu ${this.timings.isOnTimeoutMs} ms`
          : String((err && (err.message || err.code)) || 'błąd sieci').slice(0, 160);
      return { on: false, state: 'unreachable', reason };
    }
  }

  async isOn() {
    return (await this.probe()).on;
  }

  async isAppVisible() {
    if (!this.host || !this.appId) return false;
    try {
      const r = await httpRequest({ method: 'GET', url: this._restUrl(this._appPath()), timeoutMs: this.timings.requestTimeoutMs });
      if (r.status !== 200) return false;
      const j = parseJson(r.body);
      return !!j && j.visible === true;
    } catch {
      return false;
    }
  }

  async _restLaunch() {
    try {
      const r = await httpRequest({
        method: 'POST',
        url: this._restUrl(this._appPath()),
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        timeoutMs: this.timings.requestTimeoutMs,
      });
      return { ok: r.status >= 200 && r.status < 300, status: r.status };
    } catch (err) {
      return { ok: false, status: null, error: err };
    }
  }

  async _pollVisible(deadline) {
    for (;;) {
      if (await this.isAppVisible()) return true;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await sleep(Math.min(this.timings.pollMs, left));
    }
  }

  async launchApp() {
    const t0 = Date.now();
    const ms = () => Date.now() - t0;
    let method = 'rest';
    try {
      if (!this.host || !this.appId) {
        return { ok: false, method, ms: ms(), visible: false, code: 'CONFIG', error: 'Brak adresu TV lub identyfikatora aplikacji' };
      }
      let post = await this._restLaunch();
      if (post.status === 404) {
        return {
          ok: false, method, ms: ms(), visible: false, code: 'NOT_INSTALLED',
          error: 'Aplikacja Domofon nie jest zainstalowana na telewizorze',
        };
      }
      const deadline = t0 + this.timings.visibleTimeoutMs;
      let retried = false;
      for (;;) {
        if (await this.isAppVisible()) return { ok: true, method, ms: ms(), visible: true };
        const now = Date.now();
        if (now >= deadline) break;
        if (!retried && now - t0 >= this.timings.retryAfterMs) {
          retried = true;
          method = 'rest-retry';
          this.log.info('TV: aplikacja niewidoczna po 3 s – ponawiam uruchomienie (REST)');
          post = await this._restLaunch();
          continue;
        }
        await sleep(Math.min(this.timings.pollMs, deadline - now));
      }

      if (this.wsFallback) {
        this.log.info('TV: REST nie uruchomił aplikacji – próba przez WebSocket');
        const ws = await this._wsLaunch();
        if (!ws.ok) return { ok: false, method: 'ws', ms: ms(), visible: false, code: ws.code, error: ws.error };
        const visible = await this._pollVisible(Date.now() + this.timings.wsVisibleTimeoutMs);
        if (visible) return { ok: true, method: 'ws', ms: ms(), visible: true };
        return {
          ok: false, method: 'ws', ms: ms(), visible: false, code: 'NOT_VISIBLE',
          error: 'Aplikacja nie pojawiła się na ekranie TV (WebSocket)',
        };
      }
      const why = post.ok
        ? 'Aplikacja nie pojawiła się na ekranie TV'
        : post.error
          ? `Telewizor nie odpowiada (${post.error.message})`
          : `Telewizor odrzucił uruchomienie (HTTP ${post.status})`;
      return { ok: false, method, ms: ms(), visible: false, code: post.ok ? 'NOT_VISIBLE' : post.error ? post.error.code || 'NET' : 'HTTP', error: why };
    } catch (err) {
      return { ok: false, method, ms: ms(), visible: false, code: (err && err.code) || 'ERROR', error: (err && err.message) || String(err) };
    }
  }

  readToken() {
    if (!this.tokenFile) return null;
    try {
      const t = fs.readFileSync(this.tokenFile, 'utf8').trim();
      return t || null;
    } catch {
      return null;
    }
  }

  saveToken(token) {
    if (!this.tokenFile || !token) return false;
    try {
      const dir = path.dirname(this.tokenFile);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.tokenFile}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, String(token) + '\n', { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, this.tokenFile);
      fs.chmodSync(this.tokenFile, 0o600);
      return true;
    } catch (err) {
      this.log.warn(`TV: nie udało się zapisać tokenu WebSocket: ${err.message}`);
      return false;
    }
  }

  _wsUrl(token) {
    const name = Buffer.from(this.wsName, 'utf8').toString('base64');
    let url = `${this.wsScheme}://${this._hostForUrl()}:${this.wsPort}/api/v2/channels/samsung.remote.control?name=${encodeURIComponent(name)}`;
    if (token) url += `&token=${encodeURIComponent(token)}`;
    return url;
  }

  /** WebSocket launch. Resolves { ok, code?, error? }; never throws. */
  async _wsLaunch() {
    const existing = this.readToken();
    if (existing && this._registerSecret) this._registerSecret(existing);
    const url = this._wsUrl(existing);
    let ws;
    try {
      ws = await connectWs(url, { rejectUnauthorized: false, timeoutMs: this.timings.wsHandshakeTimeoutMs });
    } catch (err) {
      this.log.warn(`TV: WebSocket ${redactUrl(url)}: ${err.message}`);
      return { ok: false, code: err.code || 'NET', error: `Brak połączenia WebSocket z telewizorem (${err.message})` };
    }
    const inbox = [];
    let waiter = null;
    let closed = false;
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const msg = parseJson(data);
      if (!msg) return;
      inbox.push(msg);
      if (waiter) waiter();
    });
    ws.on('close', () => {
      closed = true;
      if (waiter) waiter();
    });
    ws.on('error', () => {});
    const waitFor = async (pred, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const idx = inbox.findIndex(pred);
        if (idx >= 0) return inbox.splice(idx, 1)[0];
        if (closed) return null;
        const left = deadline - Date.now();
        if (left <= 0) return null;
        await new Promise((resolve) => {
          const t = setTimeout(() => {
            waiter = null;
            resolve();
          }, left);
          waiter = () => {
            clearTimeout(t);
            waiter = null;
            resolve();
          };
        });
      }
    };
    try {
      const hello = await waitFor(
        (m) => m.event === 'ms.channel.connect' || m.event === 'ms.channel.unauthorized' || m.event === 'ms.channel.timeOut',
        this.timings.wsConnectTimeoutMs,
      );
      if (!hello) {
        return {
          ok: false,
          code: closed ? 'WS_CLOSED' : 'TV_TIMEOUT',
          error: closed ? 'Telewizor zamknął połączenie WebSocket' : 'Telewizor nie potwierdził połączenia WebSocket – naciśnij Zezwól na ekranie TV',
        };
      }
      if (hello.event === 'ms.channel.unauthorized') {
        return { ok: false, code: 'TV_UNAUTHORIZED', error: TV_UNAUTHORIZED_MSG };
      }
      if (hello.event === 'ms.channel.timeOut') {
        return { ok: false, code: 'TV_TIMEOUT', error: 'Nie zezwolono na połączenie z telewizorem na czas – naciśnij Zezwól na ekranie TV' };
      }
      const token = hello.data && hello.data.token ? String(hello.data.token) : null;
      if (token) {
        if (this._registerSecret) this._registerSecret(token);
        if (token !== existing && this.saveToken(token)) this.log.info('TV: zapisano nowy token WebSocket');
      }
      ws.send(
        JSON.stringify({
          method: 'ms.channel.emit',
          params: { event: 'ed.apps.launch', to: 'host', data: { appId: this.appId, action_type: 'DEEP_LINK' } },
        }),
      );
      const reply = await waitFor(
        (m) => m.event === 'ed.apps.launch' || m.event === 'ms.channel.unauthorized' || m.event === 'ms.error',
        this.timings.wsReplyTimeoutMs,
      );
      if (reply && reply.event === 'ms.channel.unauthorized') {
        return { ok: false, code: 'TV_UNAUTHORIZED', error: TV_UNAUTHORIZED_MSG };
      }
      if (reply && reply.event === 'ms.error') {
        const m = reply.data && reply.data.message ? reply.data.message : 'błąd';
        return { ok: false, code: 'TV_ERROR', error: `Telewizor zgłosił błąd: ${m}` };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, code: err.code || 'ERROR', error: err.message };
    } finally {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }
}
