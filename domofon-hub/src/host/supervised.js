// A long-running helper process (dns-sd / avahi-publish, caffeinate) that is restarted with
// backoff when it exits while it should run, and killed on stop (DESIGN.md §12.3, §12.6).
//
//   const p = new SupervisedProcess({ name, argv:[cmd, ...args], env, log, backoffMs, resetAfterMs, killGraceMs })
//   p.start()            idempotent; spawns without a shell
//   await p.stop()       SIGTERM, then SIGKILL after killGraceMs; no restart afterwards
//   p.pid                pid of the live child or null
//   p.state()            { state:'stopped'|'running'|'restarting', pid, restarts, startedAt, error }
//
// Every child is registered with the process-wide child registry (mosaic/camera.js), so it is also
// SIGKILLed when the hub exits unexpectedly.

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { trackChild, terminate, LineTail } from '../mosaic/camera.js';
import { redact, silentLog } from '../log.js';

export const DEFAULT_BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10000, 30000]);

export class SupervisedProcess extends EventEmitter {
  constructor({ name = 'proces', argv, env, log = silentLog, backoffMs = DEFAULT_BACKOFF_MS, resetAfterMs = 60000, killGraceMs = 2000 } = {}) {
    super();
    if (!Array.isArray(argv) || argv.length === 0 || !argv[0]) throw new Error('SupervisedProcess needs argv');
    this.name = name;
    this.argv = argv.map(String);
    this.env = env;
    this.log = log;
    this.backoffMs = backoffMs.length ? backoffMs : DEFAULT_BACKOFF_MS;
    this.resetAfterMs = resetAfterMs;
    this.killGraceMs = killGraceMs;
    this._want = false;
    this._proc = null;
    this._timer = null;
    this._attempt = 0;
    this._restarts = 0;
    this._startedAt = null;
    this._error = null;
    this._tail = new LineTail(10);
    this._loggedSpawnError = false;
  }

  get pid() {
    return this._proc && this._proc.exitCode === null && this._proc.signalCode === null ? this._proc.pid : null;
  }

  start() {
    if (this._want) return;
    this._want = true;
    this._attempt = 0;
    this._spawn();
  }

  _spawn() {
    this._timer = null;
    if (!this._want) return;
    const [cmd, ...args] = this.argv;
    let proc;
    try {
      proc = spawn(cmd, args, { env: this.env || process.env, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    } catch (err) {
      this._onGone(null, null, err);
      return;
    }
    trackChild(proc);
    this._proc = proc;
    this._startedAt = Date.now();
    const onData = (c) => this._tail.push(c);
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let gone = false;
    const finish = (code, signal, err) => {
      if (gone) return;
      gone = true;
      if (this._proc === proc) this._proc = null;
      this._onGone(code, signal, err, this._startedAt);
    };
    proc.once('error', (err) => finish(null, null, err));
    proc.once('exit', (code, signal) => finish(code, signal, null));
    proc.once('spawn', () => {
      this._loggedSpawnError = false;
      this.log.debug(`${this.name}: uruchomiono (pid ${proc.pid})`);
      this.emit('spawn', proc.pid);
    });
  }

  _onGone(code, signal, err, startedAt = null) {
    if (err) {
      this._error = err.code === 'ENOENT' ? `nie znaleziono programu ${this.argv[0]}` : redact(err.message);
    } else {
      const last = this._tail.last();
      this._error = `zakończył się (${signal || `kod ${code}`})${last ? `: ${last}` : ''}`;
    }
    this.emit('exit', { code, signal, error: this._error });
    if (!this._want) return;
    if (startedAt && Date.now() - startedAt >= this.resetAfterMs) this._attempt = 0;
    const delay = this.backoffMs[Math.min(this._attempt, this.backoffMs.length - 1)];
    this._attempt++;
    this._restarts++;
    const msg = `${this.name}: ${this._error} – ponowne uruchomienie za ${Math.round(delay / 100) / 10} s`;
    if (err && this._loggedSpawnError) this.log.debug(msg);
    else this.log.warn(msg);
    if (err) this._loggedSpawnError = true;
    this._timer = setTimeout(() => this._spawn(), delay);
    this._timer.unref?.();
  }

  async stop() {
    this._want = false;
    clearTimeout(this._timer);
    this._timer = null;
    const proc = this._proc;
    if (proc) await terminate(proc, this.killGraceMs);
    this._proc = null;
  }

  state() {
    let state = 'stopped';
    if (this._want) state = this.pid ? 'running' : 'restarting';
    return { state, pid: this.pid, restarts: this._restarts, startedAt: this.pid ? this._startedAt : null, error: this.pid ? null : this._error };
  }
}
