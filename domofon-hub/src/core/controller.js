// Application controller (DESIGN.md section 4): ring handling, door/gate
// commands with busy lock / rate limit / timeout, and the aggregated state.
//
// Displays (§12.4): on an accepted ring every display with launchOnRing runs
// probe() (else isOn()) and then launchApp({source, at}), all in parallel; results go to
// state().displays[].lastLaunch. A display that said it is off is skipped (code OFF, INFO); one
// whose probe failed is skipped with code UNREACHABLE (WARN with the reason); launchWhenOff
// launches in both cases. state().tv mirrors the first samsung-tizen display.
// A legacy `tv` option (SamsungTv-like) is wrapped as that display.
//
// All timestamps (`at`, `now`, `startedAt`, `lastRingAt`) are epoch milliseconds
// of the server clock; clients compare them with `state.now`, not their own clock.
//
// Hub 1.3.0 door.enabled / gate.enabled: a switched-off device keeps its integration (the
// Hik-Connect door client also serves the ring source hikconnect-callstatus; gate state polling goes
// on), but openDoor()/gate() refuse at once with {ok:false, error:'disabled', code:'DISABLED'} and
// never call it (no busy lock, no lastResult, no 'action' event). state().door/gate carry `enabled`
// (the flag) and `available` (= available(kind): integration built, type not none, switch on); both
// are fixed for the life of the process (a config change restarts the hub).

import { VERSION, ringSourceWarning, deviceEnabled } from '../config.js';
import { redact, silentLog } from '../log.js';

export const GATE_COMMANDS = ['toggle', 'open', 'close'];
const GATE_STATES = ['open', 'closed', 'opening', 'closing', 'stopped', 'unknown'];

const DEFAULT_TIMING = Object.freeze({
  minIntervalMs: 3000, // between two commands to the same device
  cmdTimeoutMs: 10000,
  tvProbeMs: 30000, // display (tv) reachable refresh while watched
  gateRefreshMs: 10000, // gate state refresh while watched
  watchTickMs: 1000, // state-change detection while watched
  probeTimeoutMs: 5000,
  launchTimeoutMs: 60000, // safety net: a display launch that never settles
  busyMaxMs: 60000, // safety net: an integration promise that never settles (ignores its abort signal)
});

export const DISPLAY_OFF_MSG = 'Telewizor jest wyłączony lub nieosiągalny';
export const DISPLAY_UNREACHABLE_MSG = 'Telewizor nie odpowiada – nie wiadomo, czy jest włączony';
export const CMD_TIMEOUT_MSG = 'brak odpowiedzi – stan nieznany';

/**
 * Wraps a legacy `tv` object (SamsungTv-like: isOn(), launchApp()) as the default samsung-tizen
 * display (§12.4), so `new Controller({ tv })` keeps working.
 */
function legacyTvDisplay(tv, cfgTv = {}) {
  return {
    id: 'samsung',
    type: 'samsung-tizen',
    name: 'Samsung TV',
    launchOnRing: cfgTv.launchOnRing !== false,
    host: cfgTv.host ?? null,
    appId: cfgTv.appId ?? null,
    isOn: () => tv.isOn(),
    launchApp: () => tv.launchApp(),
    state: () => null,
  };
}

class TimeoutError extends Error {
  constructor(ms) {
    super('timeout');
    this.code = 'TIMEOUT';
    this.ms = ms;
  }
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError(ms)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function errText(err) {
  if (!err) return 'błąd';
  return redact(err.message || String(err));
}

const VOLATILE_KEYS = new Set(['now', 'lastFrameAgeMs', 'lastAccessAgoMs', 'framesWritten']);

export class Controller {
  /**
   * `displays` (§12.4) is the list of display objects. Without it, a legacy `tv` object becomes the
   * single samsung-tizen display (launchOnRing from cfg.tv), so older callers keep working.
   */
  constructor({ cfg, log = silentLog, bus, pipeline = null, door = null, gate = null, tv = null, displays = null, ringSources = [], notify = null, timing = {} }) {
    if (!bus) throw new Error('Controller needs a bus');
    this.cfg = cfg;
    this.log = log;
    this._bus = bus;
    this._pipeline = pipeline;
    this._door = door;
    this._gate = gate;
    const list = Array.isArray(displays) ? displays.filter(Boolean) : tv ? [legacyTvDisplay(tv, cfg.tv)] : [];
    this._displays = list.map((d) => ({ d, reachable: null, probeAt: 0, probing: false, launching: false, lastLaunch: null }));
    this._ringSources = Array.isArray(ringSources) ? ringSources : [];
    this._notify = notify;
    this.timing = { ...DEFAULT_TIMING, ...timing };

    this._startedAt = Date.now();
    this._devices = {
      door: { busy: false, lastCmdAt: 0, lastResult: null },
      gate: { busy: false, lastCmdAt: 0, lastResult: null },
    };
    this._gateState = 'unknown';
    this._gateRefreshAt = 0;
    this._gateRefreshing = false;
    this._lastRingAt = null;
    this._lastRingSource = null;
    this._watchers = 0;
    this._watchTimer = null;
    this._lastSig = null;
    this._ringHandlers = new Map();
    this._started = false;

    this._onPipelineState = () => this._changed();
    if (this._pipeline && typeof this._pipeline.on === 'function') this._pipeline.on('state', this._onPipelineState);
  }

  get bus() {
    return this._bus;
  }

  // ---------------------------------------------------------------- lifecycle

  start() {
    if (this._started) return;
    this._started = true;
    for (const src of this._ringSources) {
      const handler = () => this.ring(src.type || 'source');
      this._ringHandlers.set(src, handler);
      try {
        src.on('ring', handler);
        const r = src.start && src.start();
        if (r && typeof r.catch === 'function') r.catch((err) => this.log.error(`źródło dzwonka ${src.type}: ${errText(err)}`));
      } catch (err) {
        this.log.error(`nie można uruchomić źródła dzwonka ${src.type}: ${errText(err)}`);
      }
    }
    if (this._pipeline && (this._pipeline.mode ?? this.cfg.mosaic.mode) === 'always') {
      Promise.resolve()
        .then(() => this._pipeline.start('always'))
        .catch((err) => this.log.error(`mozaika: ${errText(err)}`));
    }
    this._changed();
  }

  async stop() {
    this._started = false;
    clearInterval(this._watchTimer);
    this._watchTimer = null;
    this._watchers = 0;
    const jobs = [];
    for (const src of this._ringSources) {
      const handler = this._ringHandlers.get(src);
      if (handler) src.off('ring', handler);
      try {
        jobs.push(Promise.resolve(src.stop && src.stop()));
      } catch (err) {
        this.log.warn(`zatrzymanie źródła ${src.type}: ${errText(err)}`);
      }
    }
    this._ringHandlers.clear();
    if (this._pipeline) jobs.push(Promise.resolve().then(() => this._pipeline.stop('shutdown')));
    const results = await Promise.allSettled(jobs);
    for (const r of results) if (r.status === 'rejected') this.log.warn(`stop: ${errText(r.reason)}`);
    if (this._pipeline && typeof this._pipeline.off === 'function') this._pipeline.off('state', this._onPipelineState);
  }

  // ---------------------------------------------------------------- ring

  /** Returns true when the ring was accepted, false inside the cooldown. Never throws. */
  ring(source = 'unknown') {
    let accepted = false;
    try {
      const now = Date.now();
      const cooldownMs = (this.cfg.ring?.cooldownSec ?? 25) * 1000;
      if (this._lastRingAt !== null && now - this._lastRingAt < cooldownMs) {
        this.log.info(`dzwonek (${source}) zignorowany – trwa okres ${Math.round(cooldownMs / 1000)} s od poprzedniego`);
        return false;
      }
      accepted = true;
      this._lastRingAt = now;
      this._lastRingSource = source;
      const ev = { at: now, source };
      this.log.info(`DZWONEK (${source})`);
      this._safe(() => this._bus.emit('ring', ev), 'zdarzenie ring');
      if (this._pipeline) {
        this._safe(() => {
          const p = this._pipeline.start('ring');
          if (p && typeof p.catch === 'function') p.catch((err) => this.log.error(`mozaika (ring): ${errText(err)}`));
        }, 'start mozaiki');
      }
      // §12.4 fan-out: every display with launchOnRing, in parallel; one slow or failing display
      // never blocks the others.
      for (const rec of this._displays) {
        if (rec.d.launchOnRing === false) continue;
        this._launchDisplay(rec, ev).catch((err) => this.log.error(`uruchamianie aplikacji (${this._dname(rec)}): ${errText(err)}`));
      }
      if (this._notify && typeof this._notify.onRing === 'function') {
        this._safe(() => {
          const p = this._notify.onRing(ev);
          if (p && typeof p.catch === 'function') p.catch((err) => this.log.warn(`powiadomienie: ${errText(err)}`));
        }, 'powiadomienie');
      }
      this._changed();
    } catch (err) {
      this.log.error(`obsługa dzwonka: ${errText(err)}`);
    }
    return accepted;
  }

  _dname(rec) {
    return rec.d.name || rec.d.id || rec.d.type || 'wyświetlacz';
  }

  _probeTimeout(rec) {
    const t = rec.d.probeTimeoutMs;
    return Number.isFinite(t) && t > 0 ? t : this.timing.probeTimeoutMs;
  }

  /**
   * { on, state: 'on'|'off'|'unreachable', reason } of one display; never throws. probe() when the
   * display has it, else isOn() (false = off). A probe that throws or does not settle in time is
   * 'unreachable'.
   */
  async _probe(rec) {
    const ms = this._probeTimeout(rec);
    try {
      const r = await withTimeout(
        Promise.resolve().then(() => (typeof rec.d.probe === 'function' ? rec.d.probe() : rec.d.isOn())),
        ms,
      );
      if (r && typeof r === 'object') {
        const on = r.on === true;
        return { on, state: on ? 'on' : r.state === 'off' ? 'off' : 'unreachable', reason: r.reason ? redact(String(r.reason)) : null };
      }
      return { on: !!r, state: r ? 'on' : 'off', reason: null };
    } catch (err) {
      const reason = err instanceof TimeoutError ? `brak odpowiedzi w ciągu ${Math.max(1, Math.round(ms / 1000))} s` : errText(err);
      return { on: false, state: 'unreachable', reason };
    }
  }

  async _isOn(rec) {
    return (await this._probe(rec)).on;
  }

  /** probe() then launchApp({source, at}) for one display; the result goes to lastLaunch. */
  async _launchDisplay(rec, ctx) {
    if (rec.launching) return;
    rec.launching = true;
    const at = Date.now();
    const name = this._dname(rec);
    try {
      const p = await this._probe(rec);
      rec.reachable = p.on;
      rec.probeAt = Date.now();
      if (!p.on && !rec.d.launchWhenOff) {
        const why = p.reason ? ` (${p.reason})` : '';
        if (p.state === 'unreachable') {
          rec.lastLaunch = { at, ok: false, method: null, ms: Date.now() - at, error: `${DISPLAY_UNREACHABLE_MSG}${why}`, code: 'UNREACHABLE' };
          this.log.warn(`${name}: nie odpowiada${why} – pomijam uruchomienie aplikacji`);
        } else {
          rec.lastLaunch = { at, ok: false, method: null, ms: Date.now() - at, error: DISPLAY_OFF_MSG, code: 'OFF' };
          this.log.info(`${name}: wyłączony${why} – pomijam uruchomienie aplikacji`);
        }
        return;
      }
      if (!p.on) this.log.info(`${name}: ${p.state === 'unreachable' ? 'nie odpowiada' : 'wyłączony'}${p.reason ? ` (${p.reason})` : ''} – wybudzam i uruchamiam aplikację`);
      const r = (await withTimeout(Promise.resolve().then(() => rec.d.launchApp({ source: ctx.source, at: ctx.at })), this.timing.launchTimeoutMs)) || {};
      rec.lastLaunch = {
        at,
        ok: !!r.ok,
        method: r.method ?? null,
        ms: typeof r.ms === 'number' ? r.ms : Date.now() - at,
        error: r.ok ? null : redact(String(r.error || r.code || 'nie udało się uruchomić aplikacji')),
        code: r.ok ? null : r.code ? String(r.code) : null,
      };
      if (r.ok) this.log.info(`${name}: aplikacja uruchomiona (${r.method}, ${rec.lastLaunch.ms} ms)`);
      else this.log.warn(`${name}: aplikacja nie uruchomiona: ${rec.lastLaunch.error}`);
    } catch (err) {
      rec.lastLaunch = { at, ok: false, method: null, ms: Date.now() - at, error: errText(err), code: err && err.code ? String(err.code) : null };
      this.log.warn(`${name}: uruchamianie aplikacji: ${rec.lastLaunch.error}`);
    } finally {
      rec.launching = false;
      this._changed();
    }
  }

  // ---------------------------------------------------------------- commands

  /**
   * Opens the wicket. Resolves to {ok:true, ms} or {ok:false, error, code}
   * where code is BUSY | TOO_FAST | TIMEOUT | NOT_CONFIGURED | DISABLED | <integration code>.
   */
  openDoor(source = 'unknown') {
    if (!this._door) return Promise.resolve({ ok: false, error: 'not-configured', code: 'NOT_CONFIGURED' });
    if (!deviceEnabled(this.cfg.door)) return Promise.resolve(this._disabled('door', 'open', source));
    return this._run('door', 'open', source, (budget) => this._door.open(budget));
  }

  /** cmd: toggle | open | close. Same result shape as openDoor(). */
  async gate(cmd, source = 'unknown') {
    if (!GATE_COMMANDS.includes(cmd)) return { ok: false, error: 'bad-command', code: 'BAD_COMMAND' };
    if (!this._gate) return { ok: false, error: 'not-configured', code: 'NOT_CONFIGURED' };
    if (!deviceEnabled(this.cfg.gate)) return this._disabled('gate', cmd, source);
    const res = await this._run('gate', cmd, source, (budget) => this._gate[cmd](budget));
    if (res.code !== 'BUSY' && res.code !== 'TOO_FAST') {
      if (res.state && GATE_STATES.includes(res.state)) this._setGateState(res.state);
      this._refreshGateState(true);
    }
    return res;
  }

  /**
   * Hub 1.3.0: the button of `kind` ('door' | 'gate') may be offered – the hub built the integration,
   * its type is not none and <kind>.enabled is not false.
   */
  available(kind) {
    const dev = kind === 'door' ? this._door : kind === 'gate' ? this._gate : null;
    const sec = kind === 'door' || kind === 'gate' ? this.cfg[kind] : null;
    return !!dev && !!sec && sec.type !== 'none' && deviceEnabled(sec);
  }

  /** A command for a switched-off device: refused without touching the integration (hub 1.3.0). */
  _disabled(kind, cmd, source) {
    this.log.info(`${kind} ${cmd} ODRZUCONE: wyłączone w konfiguracji (${kind}.enabled = false, ${source})`);
    return { ok: false, error: 'disabled', code: 'DISABLED' };
  }

  /**
   * Runs one device command with the busy lock, the minimum interval and the timeout.
   *
   * fn(budget) gets { signal, deadline }: the integration must not start a request once the
   * deadline has passed, and a request that moves the device only when its whole timeout still
   * fits (digest.js budgetTimeout). On timeout the caller gets TIMEOUT at once and the signal is
   * aborted, but the device stays BUSY until fn's promise has really settled: a request still in
   * flight must never overlap with the next command (a retried toggle would reverse the gate).
   */
  async _run(kind, cmd, source, fn) {
    const dev = this._devices[kind];
    if (dev.busy) return { ok: false, error: 'busy', code: 'BUSY' };
    const now = Date.now();
    const since = now - dev.lastCmdAt;
    if (dev.lastCmdAt && since < this.timing.minIntervalMs) {
      return { ok: false, error: 'too-fast', code: 'TOO_FAST', retryAfterMs: this.timing.minIntervalMs - since };
    }
    dev.busy = true;
    dev.lastCmdAt = now;
    this._changed();
    const t0 = Date.now();
    const ac = new AbortController();
    const budget = { signal: ac.signal, deadline: t0 + this.timing.cmdTimeoutMs };
    const work = Promise.resolve().then(() => fn(budget));
    let released = false;
    let safety = null;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(safety);
      dev.busy = false;
      this._changed();
    };
    let timedOut = false;
    let result;
    try {
      const r = await withTimeout(work, this.timing.cmdTimeoutMs);
      const ok = !r || r.ok !== false;
      result = { ok, ms: Date.now() - t0 };
      if (r && r.state) result.state = r.state;
      if (!ok) {
        result.error = redact(String(r.error || 'błąd urządzenia'));
        result.code = r.code || 'DEVICE';
      }
    } catch (err) {
      if (err instanceof TimeoutError) {
        timedOut = true;
        result = { ok: false, ms: Date.now() - t0, error: CMD_TIMEOUT_MSG, code: 'TIMEOUT' };
      } else {
        result = { ok: false, ms: Date.now() - t0, error: errText(err), code: err && err.code ? String(err.code) : 'ERROR' };
      }
    }
    if (!timedOut) {
      release();
    } else {
      ac.abort();
      safety = setTimeout(() => {
        if (released) return;
        this.log.error(`${kind} ${cmd}: integracja nie zakończyła polecenia w ${this.timing.busyMaxMs} ms – zwalniam blokadę`);
        release();
      }, this.timing.busyMaxMs);
      safety.unref?.();
      work.then(
        (r) => this.log.warn(`${kind} ${cmd}: odpowiedź po przekroczeniu czasu (${Date.now() - t0} ms): ${r && r.ok === false ? 'błąd' : 'OK'}`),
        (err) => this.log.warn(`${kind} ${cmd}: zakończone po przekroczeniu czasu (${Date.now() - t0} ms): ${errText(err)}`),
      ).finally(() => {
        release();
        if (kind === 'gate') this._refreshGateState(true);
      });
    }
    const at = Date.now();
    dev.lastResult = { ok: result.ok, at, ms: result.ms, error: result.error ?? null, source, cmd, code: result.code ?? null };
    const ev = { kind, cmd, ok: result.ok, error: result.error ?? null, at, source, ms: result.ms };
    if (result.ok) this.log.info(`${kind} ${cmd} OK (${result.ms} ms, ${source})`);
    else this.log.warn(`${kind} ${cmd} BŁĄD: ${result.error} (${result.code}, ${source})`);
    this._safe(() => this._bus.emit('action', ev), 'zdarzenie action');
    this._changed();
    return result;
  }

  // ---------------------------------------------------------------- refresh / watch

  _setGateState(s) {
    if (s !== this._gateState) {
      this._gateState = s;
      this._changed();
    }
  }

  async _refreshGateState(force = false) {
    if (!this._gate || typeof this._gate.getState !== 'function' || this._gateRefreshing) return;
    if (!force && Date.now() - this._gateRefreshAt < this.timing.gateRefreshMs) return;
    this._gateRefreshing = true;
    this._gateRefreshAt = Date.now();
    try {
      const s = await withTimeout(Promise.resolve(this._gate.getState()), this.timing.probeTimeoutMs);
      this._setGateState(GATE_STATES.includes(s) ? s : 'unknown');
    } catch (err) {
      this.log.debug(`stan bramy: ${errText(err)}`);
    } finally {
      this._gateRefreshing = false;
      this._gateRefreshAt = Date.now();
    }
  }

  async _probeDisplay(rec) {
    if (rec.probing || rec.launching) return;
    rec.probing = true;
    rec.probeAt = Date.now();
    try {
      const on = await this._isOn(rec);
      if (on !== rec.reachable) {
        rec.reachable = on;
        this._changed();
      }
    } finally {
      rec.probing = false;
      rec.probeAt = Date.now();
    }
  }

  /**
   * Somebody is looking at the state (GET /api/state, SSE tick): refresh the
   * cheap probes if they are older than their period. Never blocks.
   */
  poke() {
    const now = Date.now();
    for (const rec of this._displays) {
      if (now - rec.probeAt >= this.timing.tvProbeMs) this._probeDisplay(rec).catch(() => {});
    }
    if (this._gate && now - this._gateRefreshAt >= this.timing.gateRefreshMs) this._refreshGateState().catch(() => {});
  }

  /**
   * Registers a watcher (an SSE client). While at least one is registered the
   * controller probes TV/gate periodically and emits 'state-changed' when the
   * state changes in ways no event reports (camera/ring source states).
   * Returns the unsubscribe function.
   */
  watch() {
    this._watchers++;
    if (!this._watchTimer) {
      this._lastSig = this._signature();
      this._watchTimer = setInterval(() => this._watchTick(), this.timing.watchTickMs);
    }
    this.poke();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this._watchers = Math.max(0, this._watchers - 1);
      if (this._watchers === 0) {
        clearInterval(this._watchTimer);
        this._watchTimer = null;
      }
    };
  }

  _watchTick() {
    this.poke();
    const sig = this._signature();
    if (sig !== this._lastSig) {
      this._lastSig = sig;
      this._safe(() => this._bus.emit('state-changed'), 'state-changed');
    }
  }

  _signature() {
    try {
      return JSON.stringify(this.state(), (k, v) => (VOLATILE_KEYS.has(k) ? undefined : v));
    } catch {
      return String(Math.random());
    }
  }

  _changed() {
    this._safe(() => this._bus.emit('state-changed'), 'state-changed');
  }

  _safe(fn, what) {
    try {
      return fn();
    } catch (err) {
      this.log.error(`${what}: ${errText(err)}`);
      return undefined;
    }
  }

  // ---------------------------------------------------------------- state

  _deviceInfo(dev) {
    if (!dev || typeof dev.state !== 'function') return null;
    try {
      return dev.state() || null;
    } catch {
      return null;
    }
  }

  state() {
    const cfg = this.cfg;
    let ps = {};
    try {
      ps = (this._pipeline && this._pipeline.state()) || {};
    } catch (err) {
      ps = { error: errText(err) };
    }
    const cams = Array.isArray(ps.cameras) ? ps.cameras : [];
    const cameras = cfg.cameras.map((c, i) => {
      const s = cams.find((x) => x && x.slot === i) || cams[i] || {};
      return {
        id: c.id,
        name: c.name,
        slot: i,
        state: s.state || (c.url ? 'idle' : 'disabled'),
        lastFrameAgeMs: s.lastFrameAgeMs ?? null,
        restarts: s.restarts ?? 0,
        error: s.error ?? null,
      };
    });
    const m = cfg.mosaic;
    const mosaic = {
      running: !!ps.running,
      mode: ps.mode ?? m.mode,
      startedAt: ps.startedAt ?? null,
      reason: ps.reason ?? null,
      lastAccessAgoMs: ps.lastAccessAgoMs ?? null,
      encoder: ps.encoder ?? m.encoder,
      width: ps.width ?? m.width,
      height: ps.height ?? m.height,
      fps: ps.fps ?? m.fps,
      tsClients: ps.tsClients ?? 0,
      error: ps.error ?? null,
    };
    const doorInfo = this._deviceInfo(this._door);
    const gateInfo = this._deviceInfo(this._gate);
    const sources = this._ringSources.map((src) => {
      let s = {};
      try {
        s = (typeof src.state === 'function' && src.state()) || {};
      } catch (err) {
        s = { state: 'error', error: errText(err) };
      }
      return { type: s.type || src.type || 'unknown', state: s.state ?? 'unknown', lastStatus: s.lastStatus ?? null, error: s.error ?? null };
    });
    const displays = this._displayStates();
    return {
      version: VERSION,
      now: Date.now(),
      startedAt: this._startedAt,
      cameras,
      mosaic,
      door: {
        type: this._door ? cfg.door.type : 'none',
        label: cfg.door.label,
        // hub 1.3.0: the door.enabled flag (true when absent) and whether the TV button may be shown
        enabled: deviceEnabled(cfg.door),
        available: this.available('door'),
        busy: this._devices.door.busy,
        lastResult: this._devices.door.lastResult,
        error: doorInfo?.error ?? null,
        // §5.7 Hik-Connect door: { status, lockName } (no account, no serials)
        ...(doorInfo && doorInfo.hikconnect && typeof doorInfo.hikconnect === 'object'
          ? { hikconnect: { status: doorInfo.hikconnect.status ?? 'unknown', lockName: doorInfo.hikconnect.lockName ?? null } }
          : {}),
      },
      gate: {
        type: this._gate ? cfg.gate.type : 'none',
        label: cfg.gate.label,
        enabled: deviceEnabled(cfg.gate),
        available: this.available('gate'),
        mode: cfg.gate.mode,
        confirm: cfg.gate.confirm,
        busy: this._devices.gate.busy,
        state: this._gateState,
        lastResult: this._devices.gate.lastResult,
        accessory: gateInfo?.accessory ?? null,
        resolved: gateInfo?.resolved ?? null,
        kind: gateInfo?.kind ?? null,
        commands: this._gateCommands(gateInfo),
        error: gateInfo?.error ?? null,
      },
      ring: {
        lastRingAt: this._lastRingAt,
        lastSource: this._lastRingSource,
        cooldownSec: cfg.ring.cooldownSec,
        sources,
        // §5.8: Polish warning when no source sees the real intercom button (only webhook), else null
        warning: ringSourceWarning(this._ringSources.map((src) => src && src.type)),
      },
      displays,
      tv: this._tvMirror(),
    };
  }

  /** Commands the gate accepts: a Switch (mode switch or the toggle fallback) only cycles. */
  _gateCommands(info) {
    if (!this._gate) return [];
    if (this.cfg.gate.mode === 'switch' || (info && info.kind === 'switch')) return ['toggle'];
    return GATE_COMMANDS.slice();
  }

  _displayStates() {
    return this._displays.map((rec) => {
      const info = this._deviceInfo(rec.d);
      return {
        id: rec.d.id ?? null,
        name: rec.d.name ?? null,
        type: rec.d.type ?? null,
        launchOnRing: rec.d.launchOnRing !== false,
        reachable: rec.reachable,
        lastLaunch: rec.lastLaunch,
        error: info && info.error ? redact(String(info.error)) : null,
      };
    });
  }

  /**
   * state().tv (§4, kept for backward compatibility): mirrors the first samsung-tizen display.
   * Without one it keeps the old shape with enabled:false.
   */
  _tvMirror() {
    const cfgTv = this.cfg.tv || {};
    const rec = this._displays.find((r) => r.d.type === 'samsung-tizen');
    if (!rec) {
      return { host: null, appId: cfgTv.appId ?? null, launchOnRing: cfgTv.launchOnRing ?? false, enabled: false, reachable: null, lastLaunch: null };
    }
    const ll = rec.lastLaunch;
    return {
      host: rec.d.host ?? cfgTv.host ?? null,
      appId: rec.d.appId ?? cfgTv.appId ?? null,
      launchOnRing: rec.d.launchOnRing !== false,
      enabled: true,
      reachable: rec.reachable,
      lastLaunch: ll ? { at: ll.at, ok: ll.ok, method: ll.method, ms: ll.ms, error: ll.error } : null,
    };
  }
}
