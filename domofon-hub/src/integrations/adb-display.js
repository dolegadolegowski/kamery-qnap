// Android / Google TV display driven over network ADB (DESIGN.md §12.4, type "android-adb").
//
//   new AdbDisplay({ id, name, launchOnRing, host, port=5555, adbPath='adb',
//                    component='pl.domofon.tv/.MainActivity', wakeIfOff=false, timeoutMs=8000,
//                    adbHome, env? }, { log, configDir })
//     probe()         -> { on, state:'on'|'off'|'unreachable', wakefulness, reason? }, never throws:
//                        `adb -s host:port shell dumpsys power`; on = mWakefulness Awake OR Dreaming
//                        (screensaver / Google TV ambient mode: the screen is on); off = Asleep / Dozing;
//                        unreachable = adb failed (reason = the adb error)
//     isOn()          -> boolean (probe().on), never throws
//     launchApp(ctx)  -> { ok, method:'adb', ms, error?, code? }, never throws:
//                        [input keyevent KEYCODE_WAKEUP]  (wakeIfOff, or the last probe saw Dreaming:
//                                                          the key ends the screensaver, it does not
//                                                          power anything on)
//                        am start -n <component> -a pl.domofon.action.RING --activity-reorder-to-front --es source <src>
//     state()         -> { type, id, host, port, connected, error, code }
//
// adb is spawned without a shell, one call at a time per display, each with its own timeout (8 s;
// `dumpsys power` of a probe min(timeoutMs, 5 s)). `adb connect host:port` runs before the first
// call. A shell call that fails on the transport (device missing / offline, "error: closed",
// "protocol fault", or no answer within the timeout: a stale TCP transport left in the adb server
// after the TV slept or changed Wi-Fi) drops the transport (`adb disconnect host:port`, not for
// "not found"), connects again and repeats the call ONCE. HOME and ADB_VENDOR_KEYS point at
// <configDir>/state/adb so the adb key (and with it the "always allow" decision on the TV) survives
// restarts and container rebuilds.
//
// The arguments after `shell` are joined into one command line ON THE TV, so every dynamic value is
// restricted to a safe character set (component validated by config.js, source sanitised here).
//
// Error codes: ADB_UNAUTHORIZED (the TV did not allow debugging), ADB_CONNECT, ADB_OFFLINE,
// ADB_NOT_CONNECTED, ADB_TRANSPORT (connection to the TV broken), ADB_MISSING (no adb binary),
// ADB_START_FAILED ("Error" from am start), ADB_ERROR (non-zero exit), TIMEOUT.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { safeLog } from './digest.js';
import { trackChild } from '../mosaic/camera.js';
import { redact } from '../log.js';

export const ADB_UNAUTHORIZED_MSG =
  'Telewizor nie zezwolił na debugowanie – na ekranie TV wybierz „Zezwól na debugowanie USB/sieciowe” (zaznacz „Zawsze zezwalaj z tego komputera”)';
export const RING_ACTION = 'pl.domofon.action.RING';
const MAX_OUTPUT = 256 * 1024;
const PROBE_CALL_MAX_MS = 5000;
// a shell call failing with one of these is repeated once on a fresh transport
const TRANSPORT_CODES = new Set(['ADB_NOT_CONNECTED', 'ADB_OFFLINE', 'ADB_TRANSPORT', 'TIMEOUT']);

/** Runs adb once. Resolves to {code, signal, stdout, stderr, timedOut, error}; never rejects. */
export function runAdb(adbPath, args, { timeoutMs = 8000, env } = {}) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(adbPath, args, { env: env || process.env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    } catch (err) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, error: err });
      return;
    }
    trackChild(proc);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, timedOut, ...r });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGKILL');
      } catch { /* gone */ }
    }, timeoutMs);
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (c) => {
      if (stdout.length < MAX_OUTPUT) stdout += c;
    });
    proc.stderr.on('data', (c) => {
      if (stderr.length < MAX_OUTPUT) stderr += c;
    });
    proc.once('error', (err) => finish({ code: null, signal: null, error: err }));
    proc.once('close', (code, signal) => finish({ code, signal, error: null }));
  });
}

/** Maps adb output to an error {code, error} or null. */
export function classifyAdbOutput(text) {
  const t = String(text || '');
  if (/unauthorized|failed to authenticate|not authorized|authentication failed/i.test(t)) {
    return { code: 'ADB_UNAUTHORIZED', error: ADB_UNAUTHORIZED_MSG };
  }
  if (/device offline|\boffline\b/i.test(t)) return { code: 'ADB_OFFLINE', error: 'Telewizor jest niedostępny dla adb (offline)' };
  if (/device '.*' not found|device not found|no devices\/emulators found|no devices found/i.test(t)) {
    return { code: 'ADB_NOT_CONNECTED', error: 'adb nie jest połączony z telewizorem' };
  }
  if (/failed to connect|cannot connect|unable to connect|connection refused|no route to host|network is unreachable|timed out/i.test(t)) {
    return { code: 'ADB_CONNECT', error: 'Nie można połączyć się z telewizorem przez adb (włącz debugowanie sieciowe na TV)' };
  }
  if (/error: closed|protocol fault|connection reset|broken pipe/i.test(t)) {
    return { code: 'ADB_TRANSPORT', error: 'Połączenie adb z telewizorem zostało zerwane' };
  }
  return null;
}

function lastLine(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1].slice(0, 300) : '';
}

/**
 * mWakefulness from `dumpsys power` ('Awake', 'Dreaming', 'Dozing', 'Asleep'), or null. Newer
 * Android versions print mWakefulnessRaw too; mWakefulnessChanging is not a match.
 */
export function parseWakefulness(text) {
  const m = /\bmWakefulness(?:Raw)?=([A-Za-z]+)/.exec(String(text || ''));
  return m ? m[1] : null;
}

/** Restricts a value passed to the TV shell to [A-Za-z0-9._:-]. */
export function shellSafe(value, fallback = 'ring') {
  const s = String(value ?? '').replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 64);
  return s || fallback;
}

export class AdbDisplay {
  constructor(opts = {}, { log, configDir } = {}) {
    this.id = opts.id || 'android-tv';
    this.name = opts.name || 'Android TV';
    this.launchOnRing = opts.launchOnRing !== false;
    this.host = opts.host || '';
    this.port = Number.isInteger(opts.port) ? opts.port : 5555;
    this.adbPath = opts.adbPath || 'adb';
    this.component = opts.component || 'pl.domofon.tv/.MainActivity';
    this.wakeIfOff = !!opts.wakeIfOff;
    this.timeoutMs = Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : 8000;
    this.probeCallMs = Math.min(this.timeoutMs, PROBE_CALL_MAX_MS);
    this.adbHome = opts.adbHome || path.join(configDir || path.resolve('config'), 'state', 'adb');
    this.baseEnv = opts.env || process.env;
    this.log = safeLog(log);
    const h = String(this.host);
    this.serial = `${h.includes(':') && !h.startsWith('[') ? `[${h}]` : h}:${this.port}`;
    this._connected = false;
    this._error = null;
    this._code = null;
    this._wakefulness = null; // of the last successful probe
    this._queue = Promise.resolve();
  }

  get type() {
    return 'android-adb';
  }

  /** With wakeIfOff the controller launches even when isOn() is false (the launch wakes the TV). */
  get launchWhenOff() {
    return this.wakeIfOff;
  }

  /**
   * The controller's probe timeout for this display: connect + dumpsys, and after a transport error
   * disconnect + connect + dumpsys again.
   */
  get probeTimeoutMs() {
    return this.timeoutMs * 3 + this.probeCallMs * 2 + 1000;
  }

  _env() {
    try {
      fs.mkdirSync(this.adbHome, { recursive: true, mode: 0o700 });
    } catch { /* adb reports the problem itself */ }
    return { ...this.baseEnv, HOME: this.adbHome, ADB_VENDOR_KEYS: this.adbHome };
  }

  /** Serialises adb calls of this display. */
  _serial(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /**
   * One adb call. adb's own diagnostics go to stderr (and, for `adb connect`, to stdout); the
   * stdout of `adb shell …` is the TV's command output and is not classified, so a word such as
   * "offline" in dumpsys output cannot be mistaken for an adb error.
   */
  async _exec(args, { classifyStdout = false, timeoutMs = this.timeoutMs } = {}) {
    const r = await runAdb(this.adbPath, args, { timeoutMs, env: this._env() });
    if (r.error) {
      if (r.error.code === 'ENOENT') {
        return { ok: false, code: 'ADB_MISSING', error: 'Nie znaleziono programu adb (macOS: brew install android-platform-tools)' };
      }
      return { ok: false, code: 'ADB_ERROR', error: `Nie można uruchomić adb (${r.error.code || r.error.message})` };
    }
    const text = `${r.stdout}\n${r.stderr}`;
    if (r.timedOut) return { ok: false, code: 'TIMEOUT', error: `adb nie odpowiedział w ciągu ${Math.max(1, Math.round(timeoutMs / 1000))} s`, text };
    const cls = classifyAdbOutput(classifyStdout ? text : r.stderr);
    if (cls) return { ok: false, ...cls, text };
    if (r.code !== 0) return { ok: false, code: 'ADB_ERROR', error: `adb zakończył się kodem ${r.code}${lastLine(text) ? `: ${lastLine(text)}` : ''}`, text };
    return { ok: true, text };
  }

  async _connect() {
    const r = await this._exec(['connect', this.serial], { classifyStdout: true });
    if (!r.ok) {
      this._connected = false;
      return r;
    }
    if (!/connected to/i.test(r.text)) {
      this._connected = false;
      return { ok: false, code: 'ADB_CONNECT', error: `adb connect: ${lastLine(r.text) || 'brak odpowiedzi'}` };
    }
    this._connected = true;
    return r;
  }

  /**
   * `adb -s <serial> shell <args>`. A transport failure (TRANSPORT_CODES) drops the transport in the
   * adb server (`adb disconnect`; a stale one would make `adb connect` answer "already connected"
   * and keep failing), connects again and repeats the call once.
   */
  async _shell(args, { timeoutMs } = {}) {
    if (!this._connected) {
      const c = await this._connect();
      if (!c.ok) return c;
    }
    const run = () => this._exec(['-s', this.serial, 'shell', ...args], { timeoutMs });
    let r = await run();
    if (!r.ok && TRANSPORT_CODES.has(r.code)) {
      this._connected = false;
      this.log.debug(`${this.name}: ${r.error} – ponowne połączenie adb`);
      if (r.code !== 'ADB_NOT_CONNECTED') await this._exec(['disconnect', this.serial], { classifyStdout: true });
      const c = await this._connect();
      if (!c.ok) return c;
      r = await run();
      if (!r.ok && TRANSPORT_CODES.has(r.code)) this._connected = false;
    }
    if (!r.ok && r.code === 'ADB_UNAUTHORIZED') this._connected = false;
    return r;
  }

  _record(r) {
    if (r.ok) {
      this._error = null;
      this._code = null;
    } else {
      this._error = redact(r.error || 'błąd adb');
      this._code = r.code || 'ADB_ERROR';
    }
  }

  /**
   * Power state for the controller. Dreaming (screensaver, Google TV ambient mode) counts as on: the
   * screen is on and launchApp() ends the screensaver with KEYCODE_WAKEUP. Never throws.
   */
  async probe() {
    if (!this.host) return { on: false, state: 'unreachable', wakefulness: null, reason: 'brak adresu telewizora (host)' };
    try {
      const r = await this._serial(() => this._shell(['dumpsys', 'power'], { timeoutMs: this.probeCallMs }));
      this._record(r);
      if (!r.ok) {
        this._wakefulness = null;
        this.log.debug(`${this.name}: ${r.error}`);
        return { on: false, state: 'unreachable', wakefulness: null, reason: redact(r.error || 'błąd adb'), code: r.code };
      }
      const w = parseWakefulness(r.text);
      this._wakefulness = w;
      if (w === 'Awake') return { on: true, state: 'on', wakefulness: w };
      if (w === 'Dreaming') return { on: true, state: 'on', wakefulness: w, reason: 'wygaszacz ekranu' };
      return { on: false, state: 'off', wakefulness: w, reason: w ? `mWakefulness=${w}` : 'brak mWakefulness w dumpsys power' };
    } catch (err) {
      this._wakefulness = null;
      this._record({ ok: false, code: 'ADB_ERROR', error: err.message });
      return { on: false, state: 'unreachable', wakefulness: null, reason: redact(err.message), code: 'ADB_ERROR' };
    }
  }

  async isOn() {
    return (await this.probe()).on;
  }

  async launchApp(ctx = {}) {
    const t0 = Date.now();
    const ms = () => Date.now() - t0;
    if (!this.host) return { ok: false, method: 'adb', ms: 0, code: 'CONFIG', error: 'Brak adresu telewizora (host)' };
    try {
      return await this._serial(async () => {
        // KEYCODE_WAKEUP does nothing on an awake TV, ends a screensaver (Dreaming) and, with
        // wakeIfOff, wakes a sleeping TV
        if (this.wakeIfOff || this._wakefulness === 'Dreaming') {
          const w = await this._shell(['input', 'keyevent', 'KEYCODE_WAKEUP']);
          if (!w.ok) {
            // adb itself failed (no connection, not allowed, the transport broken even after the
            // reconnect in _shell): am start would fail the same way
            if (w.code !== 'ADB_ERROR') {
              this._record(w);
              return { ok: false, method: 'adb', ms: ms(), code: w.code, error: w.error };
            }
            // the transport works, only `input` failed on the TV: am start may still succeed
            this.log.debug(`${this.name}: KEYCODE_WAKEUP nieudany (${w.error}) – mimo to uruchamiam aplikację`);
          }
        }
        const r = await this._shell([
          'am',
          'start',
          '-n',
          this.component,
          '-a',
          RING_ACTION,
          '--activity-reorder-to-front',
          '--es',
          'source',
          shellSafe(ctx.source),
        ]);
        if (!r.ok) {
          this._record(r);
          return { ok: false, method: 'adb', ms: ms(), code: r.code, error: r.error };
        }
        const lines = String(r.text).split(/\r?\n/);
        // am prints e.g. "Error type 3" followed by "Error: Activity class {…} does not exist."
        const errLine = lines.find((l) => /^\s*Error:/.test(l)) || lines.find((l) => /Error/.test(l));
        if (errLine) {
          const res = { ok: false, code: 'ADB_START_FAILED', error: `Nie udało się uruchomić aplikacji: ${errLine.trim().slice(0, 300)}` };
          this._record(res);
          return { ...res, method: 'adb', ms: ms() };
        }
        this._record({ ok: true });
        return { ok: true, method: 'adb', ms: ms() };
      });
    } catch (err) {
      this._record({ ok: false, code: 'ADB_ERROR', error: err.message });
      return { ok: false, method: 'adb', ms: ms(), code: 'ADB_ERROR', error: redact(err.message) };
    }
  }

  state() {
    return { type: 'android-adb', id: this.id, host: this.host, port: this.port, connected: this._connected, error: this._error, code: this._code };
  }
}
