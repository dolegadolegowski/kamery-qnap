// Factories that turn the normalised config into integration instances. Contract: DESIGN.md §5.6.
//
//   createDoor(cfg, deps)        -> { type:'hikvision', label, open(), state() } | HttpDoor
//                                   | Hik-Connect door (hikconnect.js) | null
//   createGate(cfg, deps)        -> HomebridgeUiGate | HapInsecureGate | HttpGate | null
//   createTv(cfg, deps)          -> SamsungTv | null
//   createRingSources(cfg, deps) -> [HikvisionRingPoller | HikConnectRingPoller | WebhookRingSource
//                                    | MqttRingSource]
//   createNotifier(cfg.notify, deps)  (re-exported from notify.js)
//
// deps = { log, configDir? }. `configDir` (the directory of config.json) is used for the default
// TV token file <configDir>/state/tv-token.txt when cfg.tv.tokenFile is null; without it the
// directory of $DOMOFON_CONFIG, else ./config, is used.
//
// One Hikvision client per config is shared by the door and the callStatus poller (sharedHikvision),
// so the client's auth latch (hikvision.js) stops BOTH after the first rejected login: a wrong
// intercom password can never turn door presses into a stream of failed logins that locks the account.
// deps.hikvision, when given, is used instead (tests / callers that build the client themselves).
//
// door.type "hikconnect" (§5.7): createHikConnectDoor with the state file
// <configDir>/state/hikconnect.json (same directory rules as the TV token file). deps.hikconnect =
// { stateFile, fetch, now, insecureLoopback, startDelayMs, timeoutMs, backoffMs, … } overrides the
// client options (tests and the CLI test); main.js passes none of them.
//
// Ring source "hikconnect-callstatus" (§5.8): HikConnectRingPoller on the SAME HikConnectClient as the
// door (one session, one state file, one latch), passed by main.js as deps.hikconnectClient
// (= door.client). Without it (door.type is not "hikconnect" but door.hikconnect has the account),
// one client is created for all such sources with the door's state-file rules
// (<configDir>/state/hikconnect.json, deps.hikconnect options). deps.hikconnectRing = poller test
// options (backoffMs, latchWatchMs, discoverDelayMs, …); main.js passes none.
//
// Every ring source is an EventEmitter with start(), stop(), state() and a `type` getter, and emits
// 'ring' with { source, at, … }. WebhookRingSource exists so that state() lists the webhook source;
// the HTTP API calls controller.ring('webhook') directly, so trigger() should not be used in
// addition to that.

import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Hikvision, HikvisionRingPoller, HIK_AUTH_LOCKED_MSG } from './hikvision.js';
import { HikConnectClient, createHikConnectDoor } from './hikconnect.js';
import { HikConnectRingPoller } from './hikconnect-ring.js';
import { HomebridgeUiGate } from './gate-homebridge-ui.js';
import { HapInsecureGate } from './gate-hap.js';
import { HttpGate, HttpDoor } from './http-action.js';
import { SamsungTv } from './samsung-tv.js';
import { MqttRingSource } from './mqtt-ring.js';
import { createNotifier } from './notify.js';
import { safeLog } from './digest.js';

export { createNotifier };
// §12.4 displays (owner E): createDisplays(cfg, deps) -> [samsung-tizen | android-adb | webhook]
export { createDisplays, createDisplay, SamsungTizenDisplay, AdbDisplay, WebhookDisplay } from './displays.js';
export { Hikvision, HikvisionRingPoller, HomebridgeUiGate, HapInsecureGate, HttpGate, HttpDoor, SamsungTv, MqttRingSource, HikConnectClient, HikConnectRingPoller };

export class WebhookRingSource extends EventEmitter {
  constructor(_opts = {}, { log } = {}) {
    super();
    this.log = safeLog(log);
    this._running = false;
    this._lastAt = null;
  }

  get type() {
    return 'webhook';
  }

  start() {
    this._running = true;
  }

  stop() {
    this._running = false;
  }

  /** Emit a ring event (for callers that route rings through the source object). */
  trigger(meta = {}) {
    this._lastAt = Date.now();
    this.emit('ring', { ...meta, source: 'webhook', at: this._lastAt });
    return true;
  }

  state() {
    return {
      type: 'webhook',
      state: this._running ? 'running' : 'stopped',
      lastStatus: this._lastAt ? new Date(this._lastAt).toISOString() : null,
      error: null,
    };
  }
}

const sharedHik = new WeakMap(); // cfg.hikvision object -> Hikvision

/** The Hikvision client shared by every integration built from this config. */
export function sharedHikvision(cfg, deps = {}) {
  if (deps.hikvision) return deps.hikvision;
  const hc = cfg && cfg.hikvision && typeof cfg.hikvision === 'object' ? cfg.hikvision : null;
  if (!hc) return new Hikvision({}, deps);
  let hik = sharedHik.get(hc);
  if (!hik) {
    hik = new Hikvision(hc, deps);
    sharedHik.set(hc, hik);
  }
  return hik;
}

export function createDoor(cfg, deps = {}) {
  const door = (cfg && cfg.door) || {};
  const type = door.type || 'none';
  if (type === 'none') return null;
  if (type === 'http') return new HttpDoor(door.http || {}, deps);
  if (type === 'hikconnect') {
    return createHikConnectDoor(door, hikConnectDeps(deps));
  }
  if (type === 'hikvision') {
    const hik = sharedHikvision(cfg, deps);
    const doorNo = door.doorNo || 1;
    let lastError = null;
    return {
      type: 'hikvision',
      label: door.label || null,
      hik,
      /** opts: optional command budget { signal, deadline } from the controller. */
      async open(opts = {}) {
        const t0 = Date.now();
        try {
          const r = await hik.openDoor(doorNo, opts);
          lastError = null;
          return { ...r, ok: true, ms: Date.now() - t0 };
        } catch (err) {
          lastError = (err && err.message) || String(err);
          throw err;
        }
      },
      state() {
        return { type: 'hikvision', error: hik.authLock ? HIK_AUTH_LOCKED_MSG : lastError };
      },
    };
  }
  safeLog(deps.log).warn(`Nieznany typ furtki: ${type}`);
  return null;
}

export function createGate(cfg, deps = {}) {
  const gate = (cfg && cfg.gate) || {};
  const type = gate.type || 'none';
  const mode = gate.mode || 'toggle';
  if (type === 'none') return null;
  if (type === 'homebridge-ui') return new HomebridgeUiGate({ ...(gate.homebridgeUi || {}), mode }, deps);
  if (type === 'hap') return new HapInsecureGate({ ...(gate.hap || {}), mode }, deps);
  if (type === 'http') return new HttpGate(gate.http || {}, deps);
  safeLog(deps.log).warn(`Nieznany typ bramy: ${type}`);
  return null;
}

/** HikConnectClient deps: deps.hikconnect test options + the state file <configDir>/state/hikconnect.json. */
function hikConnectDeps(deps = {}) {
  const o = deps.hikconnect && typeof deps.hikconnect === 'object' ? deps.hikconnect : {};
  return { ...o, log: deps.log, stateFile: o.stateFile || resolveStateFile('hikconnect.json', deps) };
}

function configDirOf(deps = {}) {
  return (
    deps.configDir ||
    deps.dir ||
    (process.env.DOMOFON_CONFIG ? path.dirname(path.resolve(process.env.DOMOFON_CONFIG)) : path.resolve('config'))
  );
}

/** <configDir>/state/<name> (configDir as for the TV token file). */
export function resolveStateFile(name, deps = {}) {
  return path.join(configDirOf(deps), 'state', name);
}

export function resolveTokenFile(cfg, deps = {}) {
  const configDir = configDirOf(deps);
  const tf = cfg && cfg.tv ? cfg.tv.tokenFile : null;
  if (tf) return path.isAbsolute(tf) ? tf : path.resolve(configDir, tf);
  return path.join(configDir, 'state', 'tv-token.txt');
}

export function createTv(cfg, deps = {}) {
  const tv = cfg && cfg.tv;
  if (!tv || !tv.host) return null;
  return new SamsungTv({ ...tv, tokenFile: resolveTokenFile(cfg, deps) }, deps);
}

export function createRingSources(cfg, deps = {}) {
  const L = safeLog(deps.log);
  const sources = (cfg && cfg.ring && Array.isArray(cfg.ring.sources) ? cfg.ring.sources : []).filter(Boolean);
  let hik = null;
  let hc = null; // { client, owned }
  const out = [];
  for (const s of sources) {
    switch (s.type) {
      case 'hikvision-callstatus':
        if (!hik) hik = sharedHikvision(cfg, deps);
        out.push(new HikvisionRingPoller({ hik, endpoint: s.endpoint || 'callStatus', intervalMs: s.intervalMs || 1000 }, deps));
        break;
      case 'hikconnect-callstatus': {
        if (!hc) {
          hc = deps.hikconnectClient
            ? { client: deps.hikconnectClient, owned: false }
            : { client: new HikConnectClient(cfg && cfg.door && cfg.door.hikconnect ? cfg.door.hikconnect : {}, hikConnectDeps(deps)), owned: true };
        }
        const o = deps.hikconnectRing && typeof deps.hikconnectRing === 'object' ? deps.hikconnectRing : {};
        out.push(
          new HikConnectRingPoller(
            {
              intervalMs: s.intervalMs || undefined,
              ...o, // test options (a shorter interval than config.json allows) win
              client: hc.client,
              serial: typeof s.serial === 'string' && s.serial ? s.serial : null,
              ownsClient: hc.owned,
            },
            deps,
          ),
        );
        break;
      }
      case 'webhook':
        out.push(new WebhookRingSource(s, deps));
        break;
      case 'mqtt':
        out.push(
          new MqttRingSource(
            { url: s.url, username: s.username, password: s.password, topic: s.topic, match: s.match },
            deps,
          ),
        );
        break;
      default:
        L.warn(`Nieznane źródło dzwonka: ${s.type}`);
    }
  }
  return out;
}
