// Configuration loading, defaults and validation (DESIGN.md section 2).
//
// loadConfig(path)      -> { cfg, path, dir, warnings }
// normalizeConfig(raw)  -> cfg   (pure; throws ConfigError with Polish problems)
// generateToken()       -> 32 url-safe characters
// publicConfig(cfg)     -> object for GET /api/config, without secrets
//
// §12 additions: clients[] (id, name, kind, token, scopes), displays[] (samsung-tizen |
// android-adb | webhook; default derived from `tv`), discovery {mdns, command},
// host {preventIdleSleep}. Extra exports: SCOPES, CLIENT_KINDS, CLIENT_ID_RE, TOKEN_RE,
// DISPLAY_TYPES, tokenProblem(), normalizeScopes().
//
// §13 additions: portal {enabled, attach {enabled, docker, network, subnet, project, service,
// intervalSec}} (default enabled:false), server.allowedHosts (extra Host names for the public
// routes' origin check). Extra exports: PORTAL_ATTACH_DEFAULTS, subnetProblem(), canonicalJson(),
// configRevision() (the §13.2.3 revision of a normalized config), readConfigFile().
//
// §5.7 addition: door.type "hikconnect" with door.hikconnect {account, password, apiUrl, lock}
// (normalized only when the type uses it or the block is present). Extra exports:
// HIKCONNECT_DEFAULT_API_URL, HIKCONNECT_LOCK_RE.
//
// §5.8 addition (hub 1.2.0): ring source {"type":"hikconnect-callstatus", "intervalMs"?: 2000
// (1000–60000), "serial"?: "<device serial>"} (Hik-Connect cloud call status; needs the account in
// door.hikconnect, also when door.type is not "hikconnect"). Extra exports: DEVICE_RING_TYPES,
// RING_NO_DEVICE_MSG, ringSourceWarning(types), HIKCONNECT_SERIAL_RE.
//
// Hub 1.3.0 addition: door.enabled / gate.enabled (boolean, default true). false hides the button on
// the TVs and makes the hub refuse the commands (404 DISABLED); the integration keeps running (the
// Hik-Connect session also serves the ring source hikconnect-callstatus). The flag is normalized only
// when false (absent, null and true leave no key), so the revision of existing configs does not change
// and "true" is the same revision as the default. Extra export: deviceEnabled(section).
//
// Problems never quote configured values, because those may contain passwords.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { registerSecret } from './log.js';

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

export const VERSION = readVersion();

export const CAMERA_IDS = ['furtka', 'brama', 'drzwi'];
export const ENCODERS = ['libx264', 'videotoolbox', 'v4l2m2m', 'vaapi', 'qsv'];
export const DOOR_TYPES = ['hikvision', 'hikconnect', 'http', 'none'];
export const GATE_TYPES = ['homebridge-ui', 'hap', 'http', 'none'];
export const GATE_MODES = ['toggle', 'garage', 'switch'];
export const RING_TYPES = ['hikvision-callstatus', 'hikconnect-callstatus', 'webhook', 'mqtt'];
// ring sources that see the real button press (a webhook needs something else to call it)
export const DEVICE_RING_TYPES = Object.freeze(['hikvision-callstatus', 'hikconnect-callstatus', 'mqtt']);
export const RING_NO_DEVICE_MSG =
  'Dzwonek z domofonu nie jest podłączony – naciśnięcie przycisku na panelu nie uruchomi telewizorów (w ring.sources nie ma źródła, które wykrywa dzwonek – najwyżej webhook). ' +
  'Włącz wykrywanie dzwonka: źródło hikconnect-callstatus (chmura Hik-Connect) albo hikvision-callstatus (lokalnie, hikvision.host)';

/**
 * Hub 1.3.0: the door/gate switch of a normalized section – false only when config.json says
 * "enabled": false (normalizeConfig keeps no key for the default).
 */
export function deviceEnabled(section) {
  return !(section && section.enabled === false);
}

/** RING_NO_DEVICE_MSG when none of the ring source types reacts to the real intercom button, else null. */
export function ringSourceWarning(types) {
  const list = Array.isArray(types) ? types : [];
  return list.some((t) => DEVICE_RING_TYPES.includes(t)) ? null : RING_NO_DEVICE_MSG;
}
// §12.1 clients and scopes, §12.4 displays
export const SCOPES = ['view', 'control', 'ring', 'admin'];
export const CLIENT_KINDS = ['tizen', 'android-tv', 'web', 'automation', 'other'];
export const CLIENT_ID_RE = /^[a-z0-9-]{1,32}$/;
export const TOKEN_RE = /^[A-Za-z0-9._~-]+$/;
export const DISPLAY_TYPES = ['samsung-tizen', 'android-adb', 'webhook'];
const DISPLAY_DEFAULTS = {
  'samsung-tizen': { id: 'samsung', name: 'Samsung TV' },
  'android-adb': { id: 'android-tv', name: 'Android TV' },
  webhook: { id: 'webhook', name: 'Webhook' },
};
const HOST_RE = /^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:]+\]$/;
const HOSTNAME_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
// §13.2.1 portal block (Portal Usług integration, attach helper)
export const PORTAL_ATTACH_DEFAULTS = Object.freeze({
  enabled: true,
  docker: 'docker',
  network: 'domofon-egress',
  subnet: '10.231.0.0/24',
  project: 'portal-service-domofon',
  service: 'web',
  intervalSec: 5,
});
const DOCKER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const COMPOSE_PROJECT_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const RESERVED_NETWORKS = ['bridge', 'host', 'none', 'default'];
const ADB_COMPONENT_RE = /^[A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+$/;
const RTSP_TRANSPORTS = ['tcp', 'udp', 'udp_multicast', 'http', 'https'];
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
// Characters that the ffmpeg tee muxer treats specially inside slave options.
const TEE_UNSAFE_RE = /[[\]|:'\\]/;
// §5.7 door.type "hikconnect" (Hik-Connect cloud): server https://host[:port] without a path,
// lock "" (the only lock on the account) or "<deviceSerial>/<channel>/<lockIndex>"
export const HIKCONNECT_DEFAULT_API_URL = 'https://api.hik-connect.com';
export const HIKCONNECT_LOCK_RE = /^[A-Za-z0-9]{1,64}\/[0-9]{1,3}\/[0-9]{1,2}$/;
export const HIKCONNECT_SERIAL_RE = /^[A-Za-z0-9]{1,64}$/; // the serial part of a lock id
const HIKCONNECT_URL_RE = /^https:\/\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)(?::(\d{1,5}))?\/?$/;
const HIKCONNECT_MAX = 128;

export class ConfigError extends Error {
  constructor(problems, message) {
    const list = (Array.isArray(problems) ? problems : [problems]).map(String);
    super(message || `Błędna konfiguracja:\n - ${list.join('\n - ')}`);
    this.name = 'ConfigError';
    this.problems = list;
  }
}

/** 32 url-safe characters (24 random bytes, base64url). */
export function generateToken() {
  return crypto.randomBytes(24).toString('base64url');
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNil = (v) => v === undefined || v === null;

function makeChecker(P) {
  const section = (v, name) => {
    if (isNil(v)) return {};
    if (!isObj(v)) {
      P.push(`${name}: oczekiwano obiektu`);
      return {};
    }
    return v;
  };
  const int = (name, v, def, { min, max } = {}) => {
    if (isNil(v)) return def;
    if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) v = Number(v.trim());
    if (!Number.isInteger(v)) {
      P.push(`${name}: oczekiwano liczby całkowitej`);
      return def;
    }
    if (min !== undefined && v < min) {
      P.push(`${name}: wartość musi wynosić co najmniej ${min}`);
      return def;
    }
    if (max !== undefined && v > max) {
      P.push(`${name}: wartość może wynosić najwyżej ${max}`);
      return def;
    }
    return v;
  };
  const num = (name, v, def, { min, max, gt } = {}) => {
    if (isNil(v)) return def;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) v = Number(v);
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      P.push(`${name}: oczekiwano liczby`);
      return def;
    }
    if (gt !== undefined && !(v > gt)) {
      P.push(`${name}: wartość musi być większa niż ${gt}`);
      return def;
    }
    if (min !== undefined && v < min) {
      P.push(`${name}: wartość musi wynosić co najmniej ${min}`);
      return def;
    }
    if (max !== undefined && v > max) {
      P.push(`${name}: wartość może wynosić najwyżej ${max}`);
      return def;
    }
    return v;
  };
  const bool = (name, v, def) => {
    if (isNil(v)) return def;
    if (typeof v === 'boolean') return v;
    P.push(`${name}: oczekiwano true lub false`);
    return def;
  };
  const str = (name, v, def) => {
    if (isNil(v)) return def;
    if (typeof v === 'number') return String(v);
    if (typeof v !== 'string') {
      P.push(`${name}: oczekiwano tekstu`);
      return def;
    }
    return v;
  };
  const oneOf = (name, v, def, list) => {
    if (isNil(v) || v === '') return def;
    if (!list.includes(v)) {
      P.push(`${name}: nieznana wartość – dozwolone: ${list.join(', ')}`);
      return def;
    }
    return v;
  };
  const required = (name, v, what = 'wymagana wartość') => {
    if (isNil(v) || (typeof v === 'string' && v.trim() === '')) {
      P.push(`${name}: ${what}`);
      return false;
    }
    return true;
  };
  const httpUrl = (name, v, { req = true } = {}) => {
    if (isNil(v) || v === '') {
      if (req) P.push(`${name}: wymagany adres http:// lub https://`);
      return null;
    }
    if (typeof v !== 'string' || !/^https?:\/\/[^\s/?#]+/i.test(v)) {
      P.push(`${name}: wymagany adres http:// lub https://`);
      return null;
    }
    const cp = credentialUrlProblem(v);
    if (cp) {
      P.push(`${name}: ${cp}`);
      return null;
    }
    return v;
  };
  const action = (name, a, { defMethod = 'POST', req = false } = {}) => {
    if (isNil(a)) {
      if (req) P.push(`${name}: wymagana akcja HTTP z polem url`);
      return null;
    }
    if (!isObj(a)) {
      P.push(`${name}: oczekiwano obiektu {method, url, headers, body}`);
      return null;
    }
    const method = String(a.method ?? defMethod).toUpperCase();
    if (!HTTP_METHODS.includes(method)) P.push(`${name}.method: dozwolone ${HTTP_METHODS.join(', ')}`);
    const url = httpUrl(`${name}.url`, a.url);
    let headers = {};
    if (!isNil(a.headers)) {
      if (!isObj(a.headers)) P.push(`${name}.headers: oczekiwano obiektu`);
      else for (const [k, v] of Object.entries(a.headers)) headers[k] = String(v);
    }
    let body = '';
    if (!isNil(a.body)) body = typeof a.body === 'string' ? a.body : JSON.stringify(a.body);
    const out = { ...a, method, url, headers, body };
    // No default here: the integration applies its own (notify: 3 s per call).
    if (!isNil(a.timeoutMs)) out.timeoutMs = int(`${name}.timeoutMs`, a.timeoutMs, undefined, { min: 200, max: 60000 });
    else delete out.timeoutMs;
    if (!isNil(a.expectStatus)) {
      const list = Array.isArray(a.expectStatus) ? a.expectStatus : [a.expectStatus];
      if (!list.every((s) => Number.isInteger(s) && s >= 100 && s <= 599)) {
        P.push(`${name}.expectStatus: oczekiwano listy kodów HTTP`);
      }
      out.expectStatus = list;
    }
    return out;
  };
  return { section, int, num, bool, str, oneOf, required, httpUrl, action };
}

function firstLanIPv4() {
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if ((a.family === 'IPv4' || a.family === 4) && !a.internal) return a.address;
      }
    }
  } catch { /* ignore */ }
  return '127.0.0.1';
}

function defaultPublicUrl(bind, port) {
  const host = bind && !['0.0.0.0', '::', '::0', ''].includes(bind) ? bind : firstLanIPv4();
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${h}:${port}`;
}

/** Same rules as server.token (§2, §12.1). Returns a Polish problem text or null. */
export function tokenProblem(token) {
  if (isNil(token) || token === '') return 'brak tokenu';
  if (typeof token !== 'string') return 'oczekiwano tekstu';
  if (token.length < 24) return 'token musi mieć co najmniej 24 znaki';
  if (!TOKEN_RE.test(token)) return 'dozwolone są tylko litery, cyfry oraz znaki - _ . ~';
  return null;
}

/** Validates a scope list; returns the de-duplicated list or null (problem pushed). */
export function normalizeScopes(list, name, P, def = ['view']) {
  if (isNil(list)) return def.slice();
  if (!Array.isArray(list) || list.length === 0 || !list.every((s) => SCOPES.includes(s))) {
    P.push(`${name}: oczekiwano niepustej listy uprawnień (${SCOPES.join(', ')})`);
    return null;
  }
  return SCOPES.filter((s) => list.includes(s));
}

function normalizeClients(rawClients, serverToken, P, c) {
  if (isNil(rawClients)) return [];
  if (!Array.isArray(rawClients)) {
    P.push('clients: oczekiwano listy klientów [{id, name, kind, token, scopes}]');
    return [];
  }
  const out = [];
  const ids = new Set(['admin']);
  const tokens = new Set(typeof serverToken === 'string' ? [serverToken] : []);
  rawClients.forEach((cl, i) => {
    const n = `clients[${i}]`;
    if (!isObj(cl)) {
      P.push(`${n}: oczekiwano obiektu {id, name, kind, token, scopes}`);
      return;
    }
    const id = typeof cl.id === 'string' ? cl.id : '';
    if (!CLIENT_ID_RE.test(id)) P.push(`${n}.id: wymagany identyfikator z małych liter, cyfr i „-” (do 32 znaków)`);
    else if (id === 'admin') P.push(`${n}.id: identyfikator „admin” jest zarezerwowany dla server.token`);
    else if (ids.has(id)) P.push(`${n}.id: powtórzony identyfikator klienta „${id}”`);
    ids.add(id);
    const tp = tokenProblem(cl.token);
    if (tp) P.push(`${n}.token: ${tp}`);
    else if (tokens.has(cl.token)) P.push(`${n}.token: token musi być inny niż server.token i tokeny pozostałych klientów`);
    else tokens.add(cl.token);
    let name = c.str(`${n}.name`, cl.name, id) || id;
    name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) || id;
    const kind = c.oneOf(`${n}.kind`, cl.kind, 'other', CLIENT_KINDS);
    const scopes = normalizeScopes(cl.scopes, `${n}.scopes`, P);
    out.push({ ...cl, id, name, kind, token: typeof cl.token === 'string' ? cl.token : null, scopes: scopes || [] });
  });
  return out;
}

function normalizeDisplays(rawDisplays, tv, dir, P, c) {
  if (isNil(rawDisplays)) {
    // §12.4: without `displays`, the `tv` block is the default samsung-tizen display.
    if (!tv.host) return [];
    return [{ ...tv, type: 'samsung-tizen', id: 'samsung', name: 'Samsung TV', launchOnRing: tv.launchOnRing }];
  }
  if (!Array.isArray(rawDisplays)) {
    P.push('displays: oczekiwano listy wyświetlaczy [{type, …}]');
    return [];
  }
  const ids = new Set();
  const out = [];
  rawDisplays.forEach((d, i) => {
    const n = `displays[${i}]`;
    if (!isObj(d)) {
      P.push(`${n}: oczekiwano obiektu {type, …}`);
      return;
    }
    const type = c.oneOf(`${n}.type`, d.type, null, DISPLAY_TYPES);
    if (!type) {
      if (isNil(d.type) || d.type === '') P.push(`${n}.type: wymagany typ (${DISPLAY_TYPES.join(', ')})`);
      return;
    }
    const defs = DISPLAY_DEFAULTS[type];
    let id;
    if (isNil(d.id) || d.id === '') {
      id = defs.id;
      for (let k = 2; ids.has(id); k++) id = `${defs.id}-${k}`;
    } else {
      id = typeof d.id === 'string' ? d.id : '';
      if (!CLIENT_ID_RE.test(id)) P.push(`${n}.id: dozwolone małe litery, cyfry i „-” (do 32 znaków)`);
      else if (ids.has(id)) P.push(`${n}.id: powtórzony identyfikator wyświetlacza „${id}”`);
    }
    ids.add(id);
    const name = c.str(`${n}.name`, d.name, defs.name) || defs.name;
    const launchOnRing = c.bool(`${n}.launchOnRing`, d.launchOnRing, true);
    const base = { ...d, type, id, name, launchOnRing };
    const hostOf = (key) => {
      const h = c.str(`${n}.${key}`, d[key], null) || null;
      if (!h) P.push(`${n}.${key}: wymagany adres IP lub nazwa hosta`);
      else if (!HOST_RE.test(h)) P.push(`${n}.${key}: podaj sam adres IP lub nazwę hosta (bez http://)`);
      return h;
    };
    if (type === 'samsung-tizen') {
      let tokenFile = c.str(`${n}.tokenFile`, d.tokenFile, null) || null;
      tokenFile = tokenFile
        ? path.resolve(dir, tokenFile)
        : path.join(dir, 'state', id === 'samsung' ? 'tv-token.txt' : `tv-token-${id}.txt`);
      out.push({
        ...base,
        host: hostOf('host'),
        appId: c.str(`${n}.appId`, d.appId, 'DomofonApp.Domofon') || 'DomofonApp.Domofon',
        wsFallback: c.bool(`${n}.wsFallback`, d.wsFallback, false),
        wsName: c.str(`${n}.wsName`, d.wsName, 'Domofon') || 'Domofon',
        tokenFile,
      });
    } else if (type === 'android-adb') {
      const component = c.str(`${n}.component`, d.component, 'pl.domofon.tv/.MainActivity') || 'pl.domofon.tv/.MainActivity';
      if (!ADB_COMPONENT_RE.test(component)) P.push(`${n}.component: oczekiwano nazwy w postaci pakiet/.Aktywnosc`);
      const adbHome = c.str(`${n}.adbHome`, d.adbHome, null);
      out.push({
        ...base,
        host: hostOf('host'),
        port: c.int(`${n}.port`, d.port, 5555, { min: 1, max: 65535 }),
        adbPath: c.str(`${n}.adbPath`, d.adbPath, 'adb') || 'adb',
        component,
        wakeIfOff: c.bool(`${n}.wakeIfOff`, d.wakeIfOff, false),
        timeoutMs: c.int(`${n}.timeoutMs`, d.timeoutMs, 8000, { min: 500, max: 60000 }),
        adbHome: adbHome ? path.resolve(dir, adbHome) : path.join(dir, 'state', 'adb'),
      });
    } else {
      const a = c.action(n, d, { defMethod: 'POST', req: true });
      out.push({ ...base, ...(a || {}), type, id, name, launchOnRing });
    }
  });
  return out;
}

const URL_PARSE_HINT =
  'adres nie daje się jednoznacznie odczytać – jeśli hasło zawiera znaki / ? # lub @, zakoduj je (/ → %2F, ? → %3F, # → %23, @ → %40)';

/**
 * A URL with credentials must parse unambiguously: otherwise the password cannot be told apart from
 * the host/path, so it can neither be registered with the log redactor nor masked by the generic
 * scheme://user:***@ pattern (and ffmpeg/the hub would print it). Rejects a userinfo part (between
 * '://' and the last '@') containing '/', '?' or '#', and anything new URL() cannot parse.
 * Returns a Polish problem text or null.
 */
export function credentialUrlProblem(url) {
  if (typeof url !== 'string') return null;
  const m = /^[a-z][a-z0-9+.-]*:\/\/(.*)$/is.exec(url);
  if (!m) return null;
  const rest = m[1];
  const at = rest.lastIndexOf('@');
  if (at >= 0 && /[/?#]/.test(rest.slice(0, at))) return URL_PARSE_HINT;
  try {
    new URL(url);
  } catch {
    return URL_PARSE_HINT;
  }
  return null;
}

function cameraUrlProblem(url) {
  if (url === '') return null;
  if (/^(rtsps?|https?):\/\/\S+/i.test(url)) return credentialUrlProblem(url);
  if (/^lavfi:.+/.test(url)) return null;
  if (/^file:.+/.test(url)) return null;
  return 'nieobsługiwany adres – dozwolone: rtsp://, rtsps://, http(s)://, lavfi:<filtr>, file:<ścieżka> lub "" (brak kamery)';
}

/**
 * Applies defaults and validates. Pure apart from reading network interfaces /
 * tmpdir for defaults. Unknown keys are preserved so integrations can read
 * optional extras (for example tv.restPort in tests).
 *
 * @param {object} raw parsed config.json
 * @param {{dir?: string}} [opts] dir = directory of the config file (for tv.tokenFile)
 */
export function normalizeConfig(raw, opts = {}) {
  if (!isObj(raw)) throw new ConfigError(['konfiguracja: oczekiwano obiektu JSON']);
  const P = [];
  const c = makeChecker(P);
  const dir = path.resolve(opts.dir || path.join(process.cwd(), 'config'));

  // ---- server
  const rs = c.section(raw.server, 'server');
  const port = c.int('server.port', rs.port, 8090, { min: 0, max: 65535 });
  const bind = c.str('server.bind', rs.bind, '0.0.0.0') || '0.0.0.0';
  const token = rs.token;
  if (isNil(token) || token === '') {
    P.push('server.token: brak tokenu – wygeneruj go poleceniem „node src/cli.js token”');
  } else if (typeof token !== 'string') {
    P.push('server.token: oczekiwano tekstu');
  } else if (token.length < 24) {
    P.push('server.token: token musi mieć co najmniej 24 znaki');
  } else if (!/^[A-Za-z0-9._~-]+$/.test(token)) {
    P.push('server.token: dozwolone są tylko litery, cyfry oraz znaki - _ . ~');
  }
  let publicUrl = isNil(rs.publicUrl) || rs.publicUrl === '' ? null : c.httpUrl('server.publicUrl', rs.publicUrl);
  if (!publicUrl) publicUrl = defaultPublicUrl(bind, port);
  publicUrl = publicUrl.replace(/\/+$/, '');
  // §13.2.9: extra Host names a page of the hub itself may have (besides localhost, *.local, IPs,
  // the publicUrl host and host.docker.internal)
  let allowedHosts = [];
  if (!isNil(rs.allowedHosts)) {
    if (!Array.isArray(rs.allowedHosts) || !rs.allowedHosts.every((h) => typeof h === 'string' && HOSTNAME_RE.test(h.trim()))) {
      P.push('server.allowedHosts: oczekiwano listy nazw hostów (same nazwy, bez http:// i portu)');
    } else {
      allowedHosts = [...new Set(rs.allowedHosts.map((h) => h.trim().toLowerCase()))];
    }
  }
  const server = { ...rs, port, bind, token: typeof token === 'string' ? token : null, publicUrl, allowedHosts };

  // ---- cameras
  let cameras = [];
  if (!Array.isArray(raw.cameras)) {
    P.push('cameras: wymagana lista dokładnie 3 kamer (furtka, brama, drzwi)');
  } else {
    if (raw.cameras.length !== 3) P.push(`cameras: wymagane dokładnie 3 kamery, podano ${raw.cameras.length}`);
    cameras = raw.cameras.slice(0, 3).map((cam, i) => {
      const name0 = `cameras[${i}]`;
      if (!isObj(cam)) {
        P.push(`${name0}: oczekiwano obiektu {id, name, url}`);
        cam = {};
      }
      const id = c.str(`${name0}.id`, cam.id, CAMERA_IDS[i]) || CAMERA_IDS[i];
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) P.push(`${name0}.id: dozwolone litery, cyfry, - i _ (do 32 znaków)`);
      const name = c.str(`${name0}.name`, cam.name, id) || id;
      let url = isNil(cam.url) ? '' : cam.url;
      if (typeof url !== 'string') {
        P.push(`${name0}.url: oczekiwano tekstu`);
        url = '';
      }
      url = url.trim();
      const up = cameraUrlProblem(url);
      if (up) P.push(`${name0}.url: ${up}`);
      const transport = c.oneOf(`${name0}.transport`, cam.transport, 'tcp', RTSP_TRANSPORTS);
      return { ...cam, id, name, slot: i, url, transport };
    });
    const seen = new Set();
    for (const cam of cameras) {
      if (seen.has(cam.id)) P.push(`cameras: powtórzony identyfikator kamery „${cam.id}”`);
      seen.add(cam.id);
    }
  }

  // ---- mosaic
  const rm = c.section(raw.mosaic, 'mosaic');
  const width = c.int('mosaic.width', rm.width, 1920, { min: 64, max: 7680 });
  const height = c.int('mosaic.height', rm.height, 1080, { min: 64, max: 4320 });
  if (width % 4 !== 0 || height % 4 !== 0) {
    P.push('mosaic.width i mosaic.height muszą być podzielne przez 4 (kafelki mają połowę rozmiaru i muszą być parzyste)');
  }
  const fps = c.int('mosaic.fps', rm.fps, 15, { min: 1, max: 60 });
  const segmentSec = c.num('mosaic.segmentSec', rm.segmentSec, 1, { gt: 0, max: 10 });
  if (!Number.isInteger(Math.round(fps * segmentSec * 1000) / 1000)) {
    P.push('mosaic.segmentSec: fps × segmentSec musi być liczbą całkowitą (klatka kluczowa co segment)');
  }
  let hlsDir = isNil(rm.hlsDir) || rm.hlsDir === '' ? path.join(os.tmpdir(), `domofon-hls-${port}`) : c.str('mosaic.hlsDir', rm.hlsDir, null);
  if (hlsDir) {
    hlsDir = path.resolve(hlsDir);
    if (TEE_UNSAFE_RE.test(hlsDir)) P.push('mosaic.hlsDir: ścieżka nie może zawierać znaków [ ] | : \' \\ (ograniczenie muxera tee w ffmpeg)');
  }
  let extraEncoderArgs = [];
  if (!isNil(rm.extraEncoderArgs)) {
    if (!Array.isArray(rm.extraEncoderArgs) || !rm.extraEncoderArgs.every((a) => typeof a === 'string' || typeof a === 'number')) {
      P.push('mosaic.extraEncoderArgs: oczekiwano listy tekstów');
    } else {
      extraEncoderArgs = rm.extraEncoderArgs.map(String);
    }
  }
  const mosaic = {
    ...rm,
    width,
    height,
    fps,
    encoder: c.oneOf('mosaic.encoder', rm.encoder, 'libx264', ENCODERS),
    bitrateKbps: c.int('mosaic.bitrateKbps', rm.bitrateKbps, 4000, { min: 100, max: 100000 }),
    segmentSec,
    listSize: c.int('mosaic.listSize', rm.listSize, 5, { min: 2, max: 60 }),
    mode: c.oneOf('mosaic.mode', rm.mode, 'on-demand', ['on-demand', 'always']),
    idleStopSec: c.int('mosaic.idleStopSec', rm.idleStopSec, 90, { min: 5, max: 86400 }),
    staleMs: c.int('mosaic.staleMs', rm.staleMs, 4000, { min: 200, max: 600000 }),
    connectTimeoutMs: c.int('mosaic.connectTimeoutMs', rm.connectTimeoutMs, 15000, { min: 1000, max: 600000 }),
    hlsDir,
    ffmpegPath: c.str('mosaic.ffmpegPath', rm.ffmpegPath, 'ffmpeg') || 'ffmpeg',
    extraEncoderArgs,
    vaapiDevice: c.str('mosaic.vaapiDevice', rm.vaapiDevice, '/dev/dri/renderD128') || '/dev/dri/renderD128',
  };

  // ---- door / gate / ring types first (they decide what is required)
  const rd = c.section(raw.door, 'door');
  const doorType = c.oneOf('door.type', rd.type, 'hikvision', DOOR_TYPES);
  const rr = c.section(raw.ring, 'ring');

  // ---- hikvision (shared)
  const rh = c.section(raw.hikvision, 'hikvision');
  const https = c.bool('hikvision.https', rh.https, false);
  const hikvision = {
    ...rh,
    host: c.str('hikvision.host', rh.host, null) || null,
    port: c.int('hikvision.port', rh.port, https ? 443 : 80, { min: 1, max: 65535 }),
    https,
    username: c.str('hikvision.username', rh.username, null),
    password: c.str('hikvision.password', rh.password, null),
    timeoutMs: c.int('hikvision.timeoutMs', rh.timeoutMs, 4000, { min: 500, max: 60000 }),
  };

  // ---- ring
  let rawSources = rr.sources;
  if (isNil(rawSources)) {
    rawSources = hikvision.host ? [{ type: 'hikvision-callstatus' }, { type: 'webhook' }] : [{ type: 'webhook' }];
  }
  let sources = [];
  if (!Array.isArray(rawSources)) {
    P.push('ring.sources: oczekiwano listy źródeł dzwonka');
  } else {
    sources = rawSources.map((s, i) => {
      const n = `ring.sources[${i}]`;
      if (!isObj(s)) {
        P.push(`${n}: oczekiwano obiektu {type, …}`);
        return { type: 'webhook' };
      }
      const type = c.oneOf(`${n}.type`, s.type, null, RING_TYPES);
      if (!type) {
        if (isNil(s.type)) P.push(`${n}.type: wymagany typ (${RING_TYPES.join(', ')})`);
        return { ...s, type: 'webhook' };
      }
      if (type === 'hikvision-callstatus') {
        return {
          ...s,
          type,
          endpoint: c.oneOf(`${n}.endpoint`, s.endpoint, 'callStatus', ['callStatus', 'callerInfo']),
          intervalMs: c.int(`${n}.intervalMs`, s.intervalMs, 1000, { min: 250, max: 60000 }),
        };
      }
      if (type === 'hikconnect-callstatus') {
        let serial = null;
        if (!isNil(s.serial) && s.serial !== '') {
          const t = typeof s.serial === 'string' ? s.serial.trim() : Number.isInteger(s.serial) && s.serial >= 0 ? String(s.serial) : null;
          if (t === null) P.push(`${n}.serial: oczekiwano tekstu`);
          else if (t !== '' && !HIKCONNECT_SERIAL_RE.test(t)) {
            P.push(`${n}.serial: oczekiwano numeru seryjnego urządzenia Hik-Connect (tylko litery i cyfry, np. AB1234567) albo "" (z door.hikconnect.lock)`);
          } else serial = t || null;
        }
        return {
          ...s,
          type,
          intervalMs: c.int(`${n}.intervalMs`, s.intervalMs, 2000, { min: 1000, max: 60000 }),
          serial,
        };
      }
      if (type === 'mqtt') {
        const url = s.url;
        if (typeof url !== 'string' || !/^mqtts?:\/\/[^\s/?#]+/i.test(url)) P.push(`${n}.url: wymagany adres mqtt://host:port`);
        else if (credentialUrlProblem(url)) P.push(`${n}.url: ${credentialUrlProblem(url)}`);
        const topic = c.str(`${n}.topic`, s.topic, 'hikvision/+/call_state');
        if (!topic) P.push(`${n}.topic: wymagany temat MQTT`);
        const match = c.str(`${n}.match`, s.match, 'ring');
        try {
          new RegExp(match, 'i');
        } catch {
          P.push(`${n}.match: niepoprawne wyrażenie regularne`);
        }
        return {
          ...s,
          type,
          url: typeof url === 'string' ? url : null,
          username: c.str(`${n}.username`, s.username, null),
          password: c.str(`${n}.password`, s.password, null),
          topic,
          match,
        };
      }
      return { ...s, type };
    });
  }
  const ring = { ...rr, cooldownSec: c.int('ring.cooldownSec', rr.cooldownSec, 25, { min: 0, max: 3600 }), sources };

  const needHik = doorType === 'hikvision' || sources.some((s) => s.type === 'hikvision-callstatus');
  if (needHik) {
    const why = '(wymagane dla door.type=hikvision lub źródła dzwonka hikvision-callstatus)';
    c.required('hikvision.host', hikvision.host, `wymagany adres domofonu ${why}`);
    c.required('hikvision.username', hikvision.username, `wymagana nazwa użytkownika ${why}`);
    c.required('hikvision.password', hikvision.password, `wymagane hasło ${why}`);
  }

  // ---- door
  const door = {
    ...rd,
    type: doorType,
    doorNo: c.int('door.doorNo', rd.doorNo, 1, { min: 1, max: 99 }),
    label: c.str('door.label', rd.label, 'Otwórz furtkę') || 'Otwórz furtkę',
    http: doorType === 'http' ? c.action('door.http', rd.http, { defMethod: 'POST', req: true }) : isObj(rd.http) ? rd.http : null,
  };
  enabledFlag(door, 'door', rd.enabled, c);
  // §5.7: the block is normalized when used or present (an absent block stays absent, so the
  // revision of a config without Hik-Connect does not change). §5.8: the ring source
  // hikconnect-callstatus needs the account too (it shares the door's Hik-Connect client).
  const hcRing = sources.findIndex((s) => s.type === 'hikconnect-callstatus');
  if (doorType === 'hikconnect' || !isNil(rd.hikconnect) || hcRing >= 0) {
    const why = doorType === 'hikconnect' ? '(wymagane dla door.type=hikconnect)' : `(wymagane dla źródła dzwonka hikconnect-callstatus, ring.sources[${hcRing}])`;
    door.hikconnect = normalizeHikConnect(rd.hikconnect, doorType === 'hikconnect' || hcRing >= 0, P, c, why);
  }

  // ---- gate
  const rg = c.section(raw.gate, 'gate');
  const gateType = c.oneOf('gate.type', rg.type, 'homebridge-ui', GATE_TYPES);
  const rgu = isObj(rg.homebridgeUi) ? rg.homebridgeUi : {};
  const rgh = isObj(rg.hap) ? rg.hap : {};
  const rgx = isObj(rg.http) ? rg.http : {};
  const homebridgeUi = {
    ...rgu,
    url: typeof rgu.url === 'string' ? rgu.url.replace(/\/+$/, '') : null,
    username: isNil(rgu.username) ? null : String(rgu.username),
    password: isNil(rgu.password) ? null : String(rgu.password),
    otp: isNil(rgu.otp) || rgu.otp === '' ? null : String(rgu.otp),
    accessory: isNil(rgu.accessory) || rgu.accessory === '' ? 'Brama' : String(rgu.accessory),
  };
  const hap = {
    ...rgh,
    host: isNil(rgh.host) || rgh.host === '' ? null : String(rgh.host),
    port: Number.isInteger(rgh.port) ? rgh.port : 0,
    pin: isNil(rgh.pin) || rgh.pin === '' ? null : String(rgh.pin),
    accessory: isNil(rgh.accessory) || rgh.accessory === '' ? 'Brama' : String(rgh.accessory),
  };
  let gateHttp = { open: rgx.open ?? null, close: rgx.close ?? null, toggle: rgx.toggle ?? null };
  if (gateType === 'homebridge-ui') {
    c.httpUrl('gate.homebridgeUi.url', homebridgeUi.url);
    c.required('gate.homebridgeUi.username', homebridgeUi.username, 'wymagana nazwa użytkownika Homebridge (config-ui-x)');
    c.required('gate.homebridgeUi.password', homebridgeUi.password, 'wymagane hasło Homebridge (config-ui-x)');
  } else if (gateType === 'hap') {
    c.required('gate.hap.host', hap.host, 'wymagany adres Homebridge');
    if (!Number.isInteger(rgh.port) || rgh.port < 1 || rgh.port > 65535) P.push('gate.hap.port: wymagany port mostka HAP (1–65535)');
    if (!hap.pin || !/^\d{3}-\d{2}-\d{3}$/.test(hap.pin)) P.push('gate.hap.pin: wymagany PIN w formacie 123-45-678');
  } else if (gateType === 'http') {
    gateHttp = {
      open: c.action('gate.http.open', rgx.open, { defMethod: 'POST' }),
      close: c.action('gate.http.close', rgx.close, { defMethod: 'POST' }),
      toggle: c.action('gate.http.toggle', rgx.toggle, { defMethod: 'POST' }),
    };
    if (!gateHttp.toggle && !(gateHttp.open && gateHttp.close)) {
      P.push('gate.http: wymagana akcja toggle albo obie akcje open i close');
    }
  }
  const gate = {
    ...rg,
    type: gateType,
    label: c.str('gate.label', rg.label, 'Brama') || 'Brama',
    confirm: c.bool('gate.confirm', rg.confirm, true),
    mode: c.oneOf('gate.mode', rg.mode, 'toggle', GATE_MODES),
    homebridgeUi,
    hap,
    http: gateHttp,
  };
  enabledFlag(gate, 'gate', rg.enabled, c);

  // ---- tv
  const rt = c.section(raw.tv, 'tv');
  const tvHost = c.str('tv.host', rt.host, null) || null;
  if (tvHost && !/^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:]+\]$/.test(tvHost)) P.push('tv.host: podaj sam adres IP lub nazwę hosta (bez http://)');
  let tokenFile = c.str('tv.tokenFile', rt.tokenFile, null) || null;
  tokenFile = tokenFile ? path.resolve(dir, tokenFile) : path.join(dir, 'state', 'tv-token.txt');
  const tv = {
    ...rt,
    host: tvHost,
    appId: c.str('tv.appId', rt.appId, 'DomofonApp.Domofon') || 'DomofonApp.Domofon',
    launchOnRing: c.bool('tv.launchOnRing', rt.launchOnRing, true),
    wsFallback: c.bool('tv.wsFallback', rt.wsFallback, false),
    wsName: c.str('tv.wsName', rt.wsName, 'Domofon') || 'Domofon',
    tokenFile,
  };

  // ---- notify
  const rn = c.section(raw.notify, 'notify');
  let onRing = [];
  if (!isNil(rn.onRing)) {
    if (!Array.isArray(rn.onRing)) P.push('notify.onRing: oczekiwano listy akcji HTTP');
    else onRing = rn.onRing.map((a, i) => c.action(`notify.onRing[${i}]`, a, { defMethod: 'GET', req: true })).filter(Boolean);
  }
  const notify = { ...rn, onRing };

  // ---- ui
  const ru = c.section(raw.ui, 'ui');
  const ui = {
    ...ru,
    title: c.str('ui.title', ru.title, 'Domofon') || 'Domofon',
    autoCloseSec: c.int('ui.autoCloseSec', ru.autoCloseSec, 180, { min: 0, max: 86400 }),
    stream: c.oneOf('ui.stream', ru.stream, 'hls', ['hls', 'ts']),
    debug: c.bool('ui.debug', ru.debug, false),
  };

  // ---- clients (§12.1): server.token stays the built-in "admin" client
  const clients = normalizeClients(raw.clients, server.token, P, c);

  // ---- displays (§12.4)
  const displays = normalizeDisplays(raw.displays, tv, dir, P, c);

  // ---- discovery (§12.3)
  const rdisc = c.section(raw.discovery, 'discovery');
  let discCommand = null;
  if (!isNil(rdisc.command)) {
    if (
      Array.isArray(rdisc.command) &&
      rdisc.command.length >= 1 &&
      rdisc.command.every((a) => typeof a === 'string' || typeof a === 'number') &&
      String(rdisc.command[0]).trim() !== ''
    ) {
      discCommand = rdisc.command.map(String);
    } else {
      P.push('discovery.command: oczekiwano listy ["program", "argument", …]');
    }
  }
  const discovery = { ...rdisc, mdns: c.bool('discovery.mdns', rdisc.mdns, true), command: discCommand };

  // ---- host (§12.6)
  const rhost = c.section(raw.host, 'host');
  const host = { ...rhost, preventIdleSleep: c.bool('host.preventIdleSleep', rhost.preventIdleSleep, false) };

  // ---- portal (§13.2.1): Portal Usług integration; the attach helper keeps the bridge container
  // on a non-internal Docker network so it reaches the hub at host.docker.internal
  const portal = normalizePortal(raw.portal, P, c);

  if (P.length) throw new ConfigError(P);
  return { ...raw, server, cameras, mosaic, hikvision, door, gate, ring, tv, notify, ui, clients, displays, discovery, host, portal };
}

/**
 * Hub 1.3.0 door.enabled / gate.enabled: must be true or false when present; only false is kept in
 * the normalized section (absent, null and true = on, the same revision as before the flag existed).
 */
function enabledFlag(section, name, v, c) {
  delete section.enabled;
  if (c.bool(`${name}.enabled`, v, true) === false) section.enabled = false;
}

/**
 * door.hikconnect {account, password, apiUrl, lock}; account and password required for the door type
 * and for the ring source hikconnect-callstatus (`why` names the reason).
 */
function normalizeHikConnect(raw, required, P, c, why = '(wymagane dla door.type=hikconnect)') {
  const n = 'door.hikconnect';
  const h = c.section(raw, n);
  const text = (key, v) => {
    const s = c.str(`${n}.${key}`, v, null);
    return typeof s === 'string' && s !== '' ? s : null;
  };
  let account = text('account', h.account);
  if (account !== null) account = account.trim() || null;
  if (account !== null) {
    if ([...account].length > HIKCONNECT_MAX) P.push(`${n}.account: login może mieć najwyżej ${HIKCONNECT_MAX} znaków`);
    if (/[\u0000-\u001f\u007f]/.test(account)) P.push(`${n}.account: login zawiera niedozwolone znaki sterujące`);
  } else if (required) {
    P.push(`${n}.account: wymagany login konta Hik-Connect – e-mail lub numer telefonu ${why}`);
  }
  const password = text('password', h.password);
  if (password !== null) {
    if ([...password].length > HIKCONNECT_MAX) P.push(`${n}.password: hasło może mieć najwyżej ${HIKCONNECT_MAX} znaków`);
  } else if (required) {
    P.push(`${n}.password: wymagane hasło konta Hik-Connect ${why}`);
  }
  let apiUrl = HIKCONNECT_DEFAULT_API_URL;
  if (!isNil(h.apiUrl) && h.apiUrl !== '') {
    const m = typeof h.apiUrl === 'string' ? HIKCONNECT_URL_RE.exec(h.apiUrl.trim()) : null;
    const port = m && m[2] !== undefined ? Number(m[2]) : null;
    if (!m || (port !== null && (port < 1 || port > 65535))) {
      P.push(`${n}.apiUrl: wymagany adres https://serwer[:port] bez ścieżki i parametrów, np. ${HIKCONNECT_DEFAULT_API_URL}`);
    } else {
      apiUrl = `https://${m[1].toLowerCase()}${port !== null && port !== 443 ? `:${port}` : ''}`;
    }
  }
  let lock = '';
  if (!isNil(h.lock)) {
    if (typeof h.lock !== 'string') P.push(`${n}.lock: oczekiwano tekstu`);
    else if (h.lock.trim() !== '' && !HIKCONNECT_LOCK_RE.test(h.lock.trim())) {
      P.push(`${n}.lock: oczekiwano "" (jedyny zamek na koncie) albo numer-seryjny/kanał/zamek, np. AB1234567/1/0`);
    } else lock = h.lock.trim();
  }
  return { ...h, account, password, apiUrl, lock };
}

/**
 * A Docker subnet for the egress network: a private IPv4 range from 10.0.0.0/8 or 172.16.0.0/12,
 * prefix /16–/28, given as its network address. Never 192.168.x.x (the home LAN lives there, and a
 * Docker route to it would cut the Mac's containers off the LAN). Returns a Polish problem or null.
 */
export function subnetProblem(cidr) {
  const why = 'oczekiwano prywatnej podsieci IPv4 z zakresu 10.0.0.0/8 lub 172.16.0.0/12 w postaci adres/prefiks (prefiks /16–/28), np. 10.231.0.0/24';
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(typeof cidr === 'string' ? cidr.trim() : '');
  if (!m) return why;
  const o = m.slice(1, 5).map(Number);
  const prefix = Number(m[5]);
  if (o.some((x) => x > 255) || prefix < 16 || prefix > 28) return why;
  if (o[0] === 192 && o[1] === 168) return 'podsieć 192.168.x.x koliduje z siecią domową – użyj np. 10.231.0.0/24';
  const ip = ((o[0] << 24) >>> 0) + (o[1] << 16) + (o[2] << 8) + o[3];
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  if (((ip & mask) >>> 0) !== ip) return `podaj adres sieci (bity hosta równe 0), np. ${[(ip & mask) >>> 24, ((ip & mask) >>> 16) & 255, ((ip & mask) >>> 8) & 255, (ip & mask) & 255].join('.')}/${prefix}`;
  const in10 = o[0] === 10;
  const in172 = o[0] === 172 && o[1] >= 16 && o[1] <= 31;
  if (!in10 && !in172) return why;
  return null;
}

function normalizePortal(rawPortal, P, c) {
  const rp = c.section(rawPortal, 'portal');
  const ra = c.section(rp.attach, 'portal.attach');
  const D = PORTAL_ATTACH_DEFAULTS;
  const name = (key, re, what) => {
    const v = c.str(`portal.attach.${key}`, ra[key], D[key]);
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s) return D[key];
    if (!re.test(s)) {
      P.push(`portal.attach.${key}: ${what}`);
      return D[key];
    }
    return s;
  };
  const docker = (c.str('portal.attach.docker', ra.docker, D.docker) || '').trim() || D.docker;
  const network = name('network', DOCKER_NAME_RE, 'dozwolone litery, cyfry oraz _ . - (do 63 znaków)');
  if (RESERVED_NETWORKS.includes(network.toLowerCase())) P.push(`portal.attach.network: to nazwa wbudowanej sieci Dockera – podaj własną nazwę, np. ${D.network}`);
  const project = name('project', COMPOSE_PROJECT_RE, 'nazwa projektu Compose: małe litery, cyfry, _ i - (np. portal-service-domofon)');
  const service = name('service', DOCKER_NAME_RE, 'nazwa usługi Compose: litery, cyfry oraz _ . - (np. web)');
  let subnet = D.subnet;
  if (!isNil(ra.subnet) && ra.subnet !== '') {
    const sp = typeof ra.subnet === 'string' ? subnetProblem(ra.subnet) : 'oczekiwano tekstu, np. 10.231.0.0/24';
    if (sp) P.push(`portal.attach.subnet: ${sp}`);
    else subnet = ra.subnet.trim();
  }
  const attach = {
    ...ra,
    enabled: c.bool('portal.attach.enabled', ra.enabled, D.enabled),
    docker,
    network,
    subnet,
    project,
    service,
    intervalSec: c.int('portal.attach.intervalSec', ra.intervalSec, D.intervalSec, { min: 2, max: 3600 }),
  };
  return { ...rp, enabled: c.bool('portal.enabled', rp.enabled, false), attach };
}

/** JSON with object keys sorted recursively (undefined values dropped), for revisions. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/**
 * §13.2.3 revision of a NORMALIZED config: the first 16 hex characters of sha256 over the canonical
 * JSON of the effective config without `_meta`. Values that only differ in form ("" vs null vs a
 * missing key that defaults to the same) give the same revision.
 */
export function configRevision(cfg) {
  if (!isObj(cfg)) return null;
  const { _meta, ...rest } = cfg;
  void _meta;
  return crypto.createHash('sha256').update(canonicalJson(rest)).digest('hex').slice(0, 16);
}

/**
 * Reads config.json as text and parses it (BOM and // or /* *\/ comments allowed), without
 * validating. Throws ConfigError with the same Polish messages as loadConfig (never file content).
 * @returns {{raw: object, text: string, hadComments: boolean}}
 */
export function readConfigFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new ConfigError([`nie znaleziono pliku konfiguracji ${file} – utwórz go poleceniem „node src/cli.js setup”`]);
    }
    throw new ConfigError([`nie można odczytać pliku konfiguracji ${file} (${err.code || 'błąd'})`]);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const stripped = stripJsonComments(text);
  let raw;
  try {
    raw = JSON.parse(stripped);
  } catch (err) {
    // Never echo the parser message: newer V8 versions quote file content (passwords).
    throw new ConfigError([`plik ${file} nie jest poprawnym JSON (${jsonErrorWhere(stripped, err)})`]);
  }
  return { raw, text, hadComments: stripped !== text };
}

function registerUrlSecrets(url) {
  if (typeof url !== 'string' || !url) return;
  // the raw password as written (before any URL parsing), so the exact string is masked too
  const raw = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i.exec(url);
  if (raw) {
    const i = raw[1].indexOf(':');
    if (i >= 0) registerSecret(raw[1].slice(i + 1));
  }
  try {
    const u = new URL(url);
    if (u.password) {
      registerSecret(u.password);
      try {
        registerSecret(decodeURIComponent(u.password));
      } catch { /* malformed escape */ }
    }
    for (const [k, v] of u.searchParams) {
      if (/token|pass|pwd|secret|key|auth/i.test(k)) registerSecret(v);
    }
  } catch { /* not a URL */ }
}

function registerActionSecrets(a) {
  if (!isObj(a)) return;
  registerUrlSecrets(a.url);
  for (const [k, v] of Object.entries(a.headers || {})) {
    if (/authorization|token|key|secret|cookie|pass/i.test(k)) {
      registerSecret(v);
      const m = /^\s*(?:Basic|Bearer|Digest)\s+(.+)$/i.exec(String(v));
      if (m) registerSecret(m[1]);
    }
  }
}

/** Registers every password, token and URL credential of cfg with the log redactor. */
export function registerConfigSecrets(cfg) {
  registerSecret(cfg.server?.token);
  for (const cam of cfg.cameras || []) registerUrlSecrets(cam.url);
  registerSecret(cfg.hikvision?.password);
  // §5.7 Hik-Connect: the login sends the MD5 of the password, which is as good as the password
  const hcPw = cfg.door?.hikconnect?.password;
  if (typeof hcPw === 'string' && hcPw !== '') {
    registerSecret(hcPw);
    registerSecret(crypto.createHash('md5').update(hcPw, 'utf8').digest('hex'));
  }
  registerSecret(cfg.gate?.homebridgeUi?.password);
  registerSecret(cfg.gate?.homebridgeUi?.otp);
  registerSecret(cfg.gate?.hap?.pin);
  registerUrlSecrets(cfg.gate?.homebridgeUi?.url);
  registerActionSecrets(cfg.door?.http);
  for (const k of ['open', 'close', 'toggle']) registerActionSecrets(cfg.gate?.http?.[k]);
  for (const a of cfg.notify?.onRing || []) registerActionSecrets(a);
  for (const s of cfg.ring?.sources || []) {
    registerSecret(s.password);
    registerUrlSecrets(s.url);
  }
  for (const cl of cfg.clients || []) registerSecret(cl.token);
  for (const d of cfg.displays || []) if (d && d.type === 'webhook') registerActionSecrets(d);
}

/** Removes // and /* *\/ comments outside strings (config.json may be written as JSONC). */
export function stripJsonComments(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function jsonErrorWhere(text, err) {
  const msg = String(err && err.message);
  let m = /line (\d+) column (\d+)/.exec(msg);
  if (m) return `wiersz ${m[1]}, kolumna ${m[2]}`;
  m = /position (\d+)/.exec(msg);
  if (m) {
    const pos = Number(m[1]);
    const before = text.slice(0, pos);
    const line = before.split('\n').length;
    const col = pos - before.lastIndexOf('\n');
    return `wiersz ${line}, kolumna ${col}`;
  }
  return 'nieznane miejsce';
}

/** Config path: argument, else $DOMOFON_CONFIG, else ./config/config.json (cwd). */
export function resolveConfigPath(argPath) {
  return path.resolve(argPath || process.env.DOMOFON_CONFIG || path.join('config', 'config.json'));
}

/**
 * Reads, validates and normalizes the config file.
 * @returns {{cfg: object, path: string, dir: string, warnings: string[]}}
 */
export function loadConfig(p) {
  const file = resolveConfigPath(p);
  const dir = path.dirname(file);
  const { raw } = readConfigFile(file);
  const warnings = [];
  if (process.platform !== 'win32') {
    try {
      const mode = fs.statSync(file).mode & 0o777;
      if (mode & 0o077) {
        warnings.push(
          `plik konfiguracji ${file} ma uprawnienia ${mode.toString(8).padStart(3, '0')} – zawiera hasła, zalecane 600 (chmod 600 ${file})`,
        );
      }
    } catch { /* ignore */ }
  }
  const cfg = normalizeConfig(raw, { dir });
  registerConfigSecrets(cfg);
  if (Array.isArray(raw.displays) && isObj(raw.tv) && raw.tv.host) {
    warnings.push('podano zarówno „displays”, jak i „tv” – obowiązuje lista „displays”, blok „tv” jest pomijany');
  }
  if (!Array.isArray(raw.displays) && cfg.tv.launchOnRing && !cfg.tv.host) {
    warnings.push('tv.host nie jest ustawiony – aplikacja nie będzie uruchamiana na telewizorze po dzwonku');
  }
  if (cfg.cameras.every((cam) => !cam.url)) warnings.push('żadna kamera nie ma ustawionego adresu (cameras[].url)');
  return { cfg, path: file, dir, warnings };
}

/**
 * Configuration safe to hand to the TV app (no passwords, tokens or camera URLs). Hub 1.3.0:
 * door/gate `enabled` = a control type is set AND the switch is on; `available` is the same value here
 * (GET /api/config also clears it when the hub could not build the integration, as state.<dev>.available).
 */
export function publicConfig(cfg) {
  const webhook = (cfg.ring?.sources || []).some((s) => s.type === 'webhook');
  const doorOn = cfg.door.type !== 'none' && deviceEnabled(cfg.door);
  const gateOn = cfg.gate.type !== 'none' && deviceEnabled(cfg.gate);
  return {
    version: VERSION,
    title: cfg.ui.title,
    publicUrl: cfg.server.publicUrl,
    ui: { title: cfg.ui.title, autoCloseSec: cfg.ui.autoCloseSec, stream: cfg.ui.stream, debug: cfg.ui.debug },
    cameras: cfg.cameras.map((cam) => ({ id: cam.id, name: cam.name, slot: cam.slot, enabled: !!cam.url })),
    mosaic: {
      width: cfg.mosaic.width,
      height: cfg.mosaic.height,
      fps: cfg.mosaic.fps,
      segmentSec: cfg.mosaic.segmentSec,
      mode: cfg.mosaic.mode,
      staleMs: cfg.mosaic.staleMs,
    },
    door: { type: cfg.door.type, label: cfg.door.label, enabled: doorOn, available: doorOn },
    gate: {
      type: cfg.gate.type,
      label: cfg.gate.label,
      confirm: cfg.gate.confirm,
      mode: cfg.gate.mode,
      enabled: gateOn,
      available: gateOn,
    },
    ring: { cooldownSec: cfg.ring.cooldownSec, webhook },
    tv: { appId: cfg.tv.appId, launchOnRing: cfg.tv.launchOnRing },
  };
}
