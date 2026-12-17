// host.preventIdleSleep (DESIGN.md §12.6): on macOS keep the Mac from idle-sleeping while the hub
// runs, so a ring is never missed. Spawns `caffeinate -i -w <hub pid>`: -i prevents idle sleep (the
// display may still sleep), -w makes caffeinate exit by itself when the hub process is gone, even
// after a SIGKILL. The child is killed on stop and restarted with backoff if it exits while the
// hub runs.
//
//   const p = new IdleSleepPreventer({ enabled, platform, pid, command, env, log })
//   p.start(); await p.stop(); p.state() -> { enabled, state, pid, restarts, error }

import { SupervisedProcess } from './supervised.js';
import { silentLog } from '../log.js';

export class IdleSleepPreventer {
  constructor({ enabled = false, platform = process.platform, pid = process.pid, command = 'caffeinate', env, log = silentLog, backoffMs, killGraceMs } = {}) {
    this.enabled = !!enabled;
    this.platform = platform;
    this.pid = pid;
    this.command = command || 'caffeinate';
    this.env = env || process.env;
    this.log = log;
    this.backoffMs = backoffMs;
    this.killGraceMs = killGraceMs;
    this._proc = null;
    this._status = this.enabled ? 'stopped' : 'disabled';
    this._reason = null;
  }

  /** argv for the current hub pid. */
  argv() {
    return [this.command, '-i', '-w', String(this.pid)];
  }

  start() {
    if (!this.enabled || this._proc) return;
    if (this.platform !== 'darwin') {
      this._status = 'unsupported';
      this._reason = 'host.preventIdleSleep działa tylko na macOS – pomijam';
      this.log.info(this._reason);
      return;
    }
    const opts = { name: 'caffeinate', argv: this.argv(), env: this.env, log: this.log };
    if (this.backoffMs) opts.backoffMs = this.backoffMs;
    if (this.killGraceMs !== undefined) opts.killGraceMs = this.killGraceMs;
    this._proc = new SupervisedProcess(opts);
    this._proc.start();
    this._status = 'running';
    this.log.info('Mac nie przejdzie w stan uśpienia, dopóki hub działa (caffeinate -i)');
  }

  async stop() {
    const p = this._proc;
    this._proc = null;
    if (p) await p.stop();
    if (this._status === 'running') this._status = 'stopped';
  }

  get childPid() {
    return this._proc ? this._proc.pid : null;
  }

  state() {
    const s = { enabled: this.enabled, state: this._status, pid: null, restarts: 0, error: this._reason };
    if (this._proc) {
      const ps = this._proc.state();
      return { ...s, state: ps.state, pid: ps.pid, restarts: ps.restarts, error: ps.error };
    }
    return s;
  }
}
