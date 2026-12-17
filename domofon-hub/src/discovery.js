// mDNS / DNS-SD advertisement of the hub (DESIGN.md §12.3).
//
//   const d = new Discovery({ discovery: cfg.discovery, title: cfg.ui.title, port, bind: cfg.server.bind, log })
//   d.start(); await d.stop(); d.state()
//
// The hub advertises `_domofon._tcp` on its port with TXT `v=1 path=/api`:
//   macOS:  dns-sd -R "<title>" _domofon._tcp local <port> v=1 path=/api
//   Linux:  avahi-publish -s "<title>" _domofon._tcp <port> v=1 path=/api   (when the binary exists)
// `discovery.command` (array) overrides the argv, for tests; the placeholders {title}, {port} and
// {type} are replaced in every element. The child is restarted with backoff and killed on stop.
//
// When the hub is bound to a loopback address (127.x, ::1, localhost) nobody else can reach it, so
// nothing is advertised (unless `discovery.command` is set).

import fs from 'node:fs';
import path from 'node:path';
import { SupervisedProcess } from './host/supervised.js';
import { silentLog } from './log.js';

export const SERVICE_TYPE = '_domofon._tcp';
export const TXT_RECORDS = Object.freeze(['v=1', 'path=/api']);

export function isLoopbackBind(bind) {
  const b = String(bind || '').trim().toLowerCase();
  return b === 'localhost' || b === '::1' || b === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(b);
}

/** Absolute path of `name` on `envPath` (PATH string), or null. */
export function findExecutable(name, envPath = process.env.PATH || '') {
  if (name.includes('/')) return fs.existsSync(name) ? name : null;
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch { /* not here */ }
  }
  return null;
}

/**
 * The argv to spawn, or {argv:null, reason} when mDNS cannot be used.
 * @returns {{argv: string[]|null, via?: string, reason?: string}}
 */
export function mdnsArgv({ platform = process.platform, title = 'Domofon', port, command = null, envPath } = {}) {
  const name = String(title || 'Domofon');
  const p = String(port);
  if (Array.isArray(command) && command.length) {
    const sub = (s) => String(s).replaceAll('{title}', name).replaceAll('{port}', p).replaceAll('{type}', SERVICE_TYPE);
    return { argv: command.map(sub), via: 'command' };
  }
  if (platform === 'darwin') {
    return { argv: ['dns-sd', '-R', name, SERVICE_TYPE, 'local', p, ...TXT_RECORDS], via: 'dns-sd' };
  }
  if (platform === 'linux') {
    const bin = findExecutable('avahi-publish', envPath);
    if (!bin) return { argv: null, reason: 'brak programu avahi-publish (pakiet avahi-utils)' };
    return { argv: [bin, '-s', name, SERVICE_TYPE, p, ...TXT_RECORDS], via: 'avahi-publish' };
  }
  return { argv: null, reason: `system ${platform} nie jest obsługiwany` };
}

export class Discovery {
  /**
   * @param {object} o
   * @param {{mdns: boolean, command: string[]|null}} o.discovery
   * @param {string} o.title service instance name (ui.title)
   * @param {number} o.port the port the hub really listens on
   * @param {string} [o.bind] server.bind
   * @param {string} [o.platform] process.platform (tests)
   * @param {object} [o.env] environment for the child (PATH lookup)
   * @param {number[]} [o.backoffMs]
   */
  constructor({ discovery = {}, title = 'Domofon', port, bind = '0.0.0.0', platform = process.platform, env, log = silentLog, backoffMs, killGraceMs } = {}) {
    this.enabled = discovery.mdns !== false;
    this.command = discovery.command || null;
    this.title = title;
    this.port = port;
    this.bind = bind;
    this.platform = platform;
    this.env = env || process.env;
    this.log = log;
    this.backoffMs = backoffMs;
    this.killGraceMs = killGraceMs;
    this._proc = null;
    this._status = this.enabled ? 'stopped' : 'disabled';
    this._reason = null;
    this._via = null;
  }

  start() {
    if (!this.enabled || this._proc) return;
    if (!this.command && isLoopbackBind(this.bind)) {
      this._status = 'unavailable';
      this._reason = 'serwer nasłuchuje tylko lokalnie (server.bind) – ogłoszenie mDNS pominięte';
      this.log.info(`mDNS: ${this._reason}`);
      return;
    }
    const r = mdnsArgv({ platform: this.platform, title: this.title, port: this.port, command: this.command, envPath: this.env.PATH });
    if (!r.argv) {
      this._status = 'unavailable';
      this._reason = r.reason;
      this.log.info(`mDNS niedostępne: ${r.reason} – aplikacje muszą znać adres huba`);
      return;
    }
    this._via = r.via;
    const opts = { name: 'mDNS', argv: r.argv, env: this.env, log: this.log };
    if (this.backoffMs) opts.backoffMs = this.backoffMs;
    if (this.killGraceMs !== undefined) opts.killGraceMs = this.killGraceMs;
    this._proc = new SupervisedProcess(opts);
    this._proc.start();
    this._status = 'running';
    this.log.info(`mDNS: ogłaszam ${SERVICE_TYPE} „${this.title}” na porcie ${this.port} (${r.via})`);
  }

  async stop() {
    const p = this._proc;
    this._proc = null;
    if (p) await p.stop();
    if (this.enabled && this._status === 'running') this._status = 'stopped';
  }

  get pid() {
    return this._proc ? this._proc.pid : null;
  }

  state() {
    const s = { enabled: this.enabled, state: this._status, via: this._via, pid: null, restarts: 0, error: this._reason };
    if (this._proc) {
      const ps = this._proc.state();
      return { ...s, state: ps.state, pid: ps.pid, restarts: ps.restarts, error: ps.error };
    }
    return s;
  }
}
