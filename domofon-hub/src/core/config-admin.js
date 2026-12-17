// Reading and changing config.json over the admin API (DESIGN.md §13.2.3, §13.2.4).
//
//   const ca = new ConfigAdmin({ file, dir, cfg, log })
//   ca.read()                 -> { status, body }   GET /api/admin/config
//   await ca.apply({ patch, source, baseRevision, dryRun, by })
//                             -> { status, body, restart }   PUT /api/admin/config
//
// The file on disk is the reference: GET normalizes the current file, and PUT merges the patch into
// the RAW file content (unknown keys, the `tv` block, relative paths and missing defaults stay as
// they were), validates the result with normalizeConfig and writes it atomically (temp file +
// rename, mode 0600) after copying the previous file to config.json.bak-<epochms> (the last 5 are
// kept). The revision (config.js configRevision) is computed over the normalized config, so a patch
// that only spells out defaults is "unchanged" and causes no restart. Calls are serialized.
//
// Patch rules: objects merge recursively; null deletes a key (the default applies again); arrays
// replace, except the top-level `cameras` and `displays`, which merge element-wise by `id`
// (`{"id":…, "$remove":true}` removes an element); {"$keep":true} keeps the current value (any
// position; inside a replaced array it refers to the element at the same index), and an absent key
// is kept anyway; a camera url null means "no camera". server.token, clients and _meta are refused.
//
// Only the paths in PATCHABLE (the fields the Portal package maps, §13.4) may be patched (DESIGN §11
// [H] review fix): everything that names a program, an argv, a file location, an HTTP action or the
// server/Portal plumbing (discovery.command, mosaic.ffmpegPath/hlsDir, host.caffeinatePath,
// displays[].adbPath/adbHome/tokenFile, tv.*, notify.*, door/gate http, portal.*, server.* except
// publicUrl) answers 400 forbidden-key and stays editable only on the Mac (CLI / config.json).
// Camera URLs set over the API must be rtsp(s):// or http(s):// (lavfi:/file: only via the file), and
// a patch that moves a credential to another endpoint (intercom, Homebridge, HAP, the Hik-Connect
// server of door.hikconnect) must supply that credential again (422), so a stored password is never
// sent to a new address.
//
// Responses never contain secrets: GET replaces every secret value by null and reports in
// `secrets` whether each one is set; error problems are Polish and never quote values.
//
// Hub 1.3.0: door.enabled and gate.enabled are patchable (true/false; null = back to the default
// true). normalizeConfig keeps the flag only when false, so writing true to a config without it is
// "unchanged" (no write, no restart); GET shows the effective value (true when absent).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  normalizeConfig,
  readConfigFile,
  configRevision,
  canonicalJson,
  registerConfigSecrets,
  ConfigError,
  CAMERA_IDS,
  deviceEnabled,
} from '../config.js';
import { redact, silentLog } from '../log.js';
import { sanitizeLabel } from './sanitize.js';

export const BACKUPS_KEPT = 5;
// always refused (with these exact keys); everything else outside PATCHABLE is refused too
export const FORBIDDEN_PATCH_KEYS = Object.freeze(['server.token', 'clients', '_meta']);
const MAX_DEPTH = 24;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const DISPLAY_DEFAULT_IDS = { 'samsung-tizen': 'samsung', 'android-adb': 'android-tv', webhook: 'webhook' };
const DELETE = Symbol('delete');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? undefined : structuredClone(v));

// §13.4 / §11 [H]: what PUT /api/admin/config may change. LEAF = one scalar value (or null / $keep);
// an object = a section merged key by key; {$byId} = cameras/displays merged element-wise by id;
// {$items} = an array that replaces the current one, each element {$keep:true} or a new element.
const LEAF = true;
export const PATCHABLE = Object.freeze({
  cameras: { $byId: { id: LEAF, name: LEAF, url: LEAF, enabled: LEAF, transport: LEAF } },
  mosaic: { mode: LEAF, width: LEAF, height: LEAF, fps: LEAF, bitrateKbps: LEAF, encoder: LEAF, idleStopSec: LEAF },
  hikvision: { host: LEAF, port: LEAF, https: LEAF, username: LEAF, password: LEAF },
  door: { type: LEAF, enabled: LEAF, doorNo: LEAF, label: LEAF, hikconnect: { account: LEAF, password: LEAF, apiUrl: LEAF, lock: LEAF } },
  ring: { cooldownSec: LEAF, sources: { $items: { type: LEAF, endpoint: LEAF, intervalMs: LEAF, serial: LEAF } } },
  gate: {
    type: LEAF,
    enabled: LEAF,
    label: LEAF,
    confirm: LEAF,
    mode: LEAF,
    homebridgeUi: { url: LEAF, username: LEAF, password: LEAF, accessory: LEAF },
    hap: { host: LEAF, port: LEAF, pin: LEAF },
  },
  displays: {
    $byId: { id: LEAF, type: LEAF, name: LEAF, host: LEAF, appId: LEAF, component: LEAF, launchOnRing: LEAF, wakeIfOff: LEAF, launchWhenOff: LEAF, wsFallback: LEAF, wsName: LEAF },
  },
  server: { publicUrl: LEAF },
  ui: { autoCloseSec: LEAF },
  host: { preventIdleSleep: LEAF },
  discovery: { mdns: LEAF },
});
// new ring sources / display types that may be created over the API (mqtt sources carry a broker
// URL and credentials, webhook displays an arbitrary request: those are CLI-only).
// hikconnect-callstatus (§5.8, hub 1.2.0) takes `intervalMs` and `serial`; it uses door.hikconnect.
const API_RING_TYPES = Object.freeze(['hikvision-callstatus', 'hikconnect-callstatus', 'webhook']);
const API_DISPLAY_TYPES = Object.freeze(['samsung-tizen', 'android-adb']);
export const API_CAMERA_URL_RE = /^(rtsps?|https?):\/\/\S+$/i;

export class PatchError extends Error {
  constructor(body) {
    super(body.reason || body.error);
    this.status = 400;
    this.body = body;
  }
}

const badPatch = (p, reason) => new PatchError({ error: 'bad-patch', path: p, reason });
const forbidden = (key) => new PatchError({ error: 'forbidden-key', key });

/** {"$keep": true} and nothing else. */
export function isKeep(v) {
  return isObj(v) && v.$keep === true && Object.keys(v).length === 1;
}

/** Throws PatchError (400) for a patch that is not an object, touches a forbidden key or misuses a marker. */
export function checkPatch(patch) {
  if (!isObj(patch)) throw badPatch('', 'patch musi być obiektem JSON');
  if (Object.hasOwn(patch, 'clients')) throw forbidden('clients');
  if (Object.hasOwn(patch, '_meta')) throw forbidden('_meta');
  if (Object.hasOwn(patch, 'server')) {
    const s = patch.server;
    // deleting or replacing the whole block would drop server.token too
    if (s === null || (!isObj(s) && !isKeep(s))) throw forbidden('server.token');
    if (Object.hasOwn(s, 'token')) throw forbidden('server.token');
  }
  walk(patch, '', 0);
  allowSection(patch, PATCHABLE, '');
}

const isScalar = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);

function allowLeaf(v, p) {
  if (isKeep(v) || isScalar(v)) return;
  throw badPatch(p, 'oczekiwano pojedynczej wartości');
}

function allowElement(el, spec, p, { byId }) {
  if (isKeep(el)) {
    if (byId) throw badPatch(p, 'każdy element musi mieć tekstowe pole id');
    return;
  }
  if (!isObj(el)) throw badPatch(p, 'oczekiwano obiektu');
  for (const k of Object.keys(el)) {
    const kp = `${p}.${k}`;
    if (k === '$remove' && byId) continue; // shape checked by walk()
    if (!Object.hasOwn(spec, k)) throw forbidden(kp);
    allowLeaf(el[k], kp);
  }
}

/** Throws forbidden-key for every path outside PATCHABLE (and bad-patch for a wrong shape). */
function allowSection(v, spec, p) {
  if (isKeep(v)) return;
  if (!isObj(v)) throw badPatch(p, p ? 'oczekiwano obiektu (całej sekcji nie można usunąć ani zastąpić)' : 'patch musi być obiektem JSON');
  for (const k of Object.keys(v)) {
    const kp = p ? `${p}.${k}` : k;
    if (!Object.hasOwn(spec, k)) throw forbidden(kp);
    const sub = spec[k];
    const x = v[k];
    if (sub === LEAF) {
      allowLeaf(x, kp);
      continue;
    }
    if (sub.$byId || sub.$items) {
      if (isKeep(x)) continue;
      if (!Array.isArray(x)) throw badPatch(kp, 'oczekiwano listy');
      x.forEach((el, i) => {
        const ep = `${kp}[${i}]`;
        allowElement(el, sub.$byId || sub.$items, ep, { byId: !!sub.$byId });
        if (!isObj(el) || typeof el.type !== 'string') return;
        if (kp === 'displays' && !API_DISPLAY_TYPES.includes(el.type)) {
          throw badPatch(`${ep}.type`, `przez API dozwolone tylko typy ${API_DISPLAY_TYPES.join(', ')} – inne wyświetlacze ustaw w config.json (CLI)`);
        }
        if (kp === 'ring.sources' && !API_RING_TYPES.includes(el.type)) {
          throw badPatch(`${ep}.type`, `przez API można dodać tylko źródła ${API_RING_TYPES.join(', ')} – MQTT ustaw w config.json (CLI)`);
        }
      });
      continue;
    }
    allowSection(x, sub, kp);
  }
}

/** §11 [H]: camera URLs set over the API must be stream URLs (lavfi:/file: run ffmpeg on local files). */
export function apiCameraUrlProblems(patch) {
  const out = [];
  if (!Array.isArray(patch?.cameras)) return out;
  patch.cameras.forEach((el, i) => {
    if (!isObj(el) || typeof el.url !== 'string') return;
    const u = el.url.trim();
    if (u !== '' && !API_CAMERA_URL_RE.test(u)) {
      out.push(`cameras[${typeof el.id === 'string' ? el.id : i}].url: przez API dozwolone tylko adresy rtsp://, rtsps://, http:// i https:// (lavfi: i file: tylko w config.json przez CLI)`);
    }
  });
  return out;
}

const lower = (s) => (typeof s === 'string' && s.trim() !== '' ? s.trim().toLowerCase() : null);
const secretSet = (v) => typeof v === 'string' && v !== '';

function urlOrigin(u) {
  if (typeof u !== 'string' || u.trim() === '') return null;
  try {
    const x = new URL(u.trim());
    return `${x.protocol}//${x.host}`.toLowerCase();
  } catch {
    return `invalid:${u.trim().toLowerCase()}`;
  }
}

function hikEndpoint(c) {
  const h = isObj(c?.hikvision) ? c.hikvision : {};
  const host = lower(h.host);
  if (!host) return null;
  const https = h.https === true;
  const port = Number.isInteger(h.port) ? h.port : https ? 443 : 80;
  return `${https ? 'https' : 'http'}://${host}:${port}`;
}

const HIKCONNECT_DEFAULT_ORIGIN = 'https://api.hik-connect.com:443';

/** §5.7: scheme://host:port of the Hik-Connect server (the default when the block has no apiUrl). */
function hikConnectEndpoint(c) {
  const h = isObj(c?.door?.hikconnect) ? c.door.hikconnect : null;
  if (!h) return null;
  if (typeof h.apiUrl !== 'string' || h.apiUrl.trim() === '') return HIKCONNECT_DEFAULT_ORIGIN;
  try {
    const u = new URL(h.apiUrl.trim());
    return `${u.protocol}//${u.hostname}:${u.port || (u.protocol === 'https:' ? 443 : 80)}`.toLowerCase();
  } catch {
    return `invalid:${h.apiUrl.trim().toLowerCase()}`;
  }
}

function hapEndpoint(c) {
  const h = isObj(c?.gate?.hap) ? c.gate.hap : {};
  const host = lower(h.host);
  return host ? `${host}:${Number.isInteger(h.port) ? h.port : ''}` : null;
}

/** The patch itself carries a new value for this secret (not absent, null or $keep). */
function patchProvides(patch, dotted) {
  let cur = patch;
  for (const k of dotted.split('.')) {
    if (!isObj(cur)) return false;
    cur = cur[k];
  }
  return secretSet(cur);
}

/**
 * §11 [H]: an endpoint that receives a stored credential (intercom host/port/https + password,
 * Homebridge URL origin + password, HAP host/port + PIN) may change only together with that
 * credential, so a patch cannot redirect a password it does not know. Clearing an endpoint is fine.
 * @param {object|null} before current config (normalized; the raw file when it is invalid)
 * @param {object} after normalized merged config
 */
export function credentialMoveProblems(before, after, patch) {
  const out = [];
  const check = (b, a, secretPath, secretIsSet, problem) => {
    if (a === null || a === b || !secretIsSet) return;
    if (!patchProvides(patch, secretPath)) out.push(problem);
  };
  check(hikEndpoint(before), hikEndpoint(after), 'hikvision.password', secretSet(after?.hikvision?.password), 'hikvision.host: zmiana adresu, portu lub protokołu domofonu wymaga ponownego podania hasła (hikvision.password)');
  const hbBefore = urlOrigin(before?.gate?.homebridgeUi?.url);
  const hbAfter = urlOrigin(after?.gate?.homebridgeUi?.url);
  check(hbBefore, hbAfter, 'gate.homebridgeUi.password', secretSet(after?.gate?.homebridgeUi?.password), 'gate.homebridgeUi.url: zmiana adresu Homebridge wymaga ponownego podania hasła (gate.homebridgeUi.password)');
  if (hbAfter !== null && hbAfter !== hbBefore && secretSet(after?.gate?.homebridgeUi?.otp)) {
    out.push('gate.homebridgeUi.url: przy ustawionym kodzie OTP adres Homebridge można zmienić tylko w config.json (CLI)');
  }
  check(hapEndpoint(before), hapEndpoint(after), 'gate.hap.pin', secretSet(after?.gate?.hap?.pin), 'gate.hap.host: zmiana adresu lub portu mostka HAP wymaga ponownego podania PIN-u (gate.hap.pin)');
  check(hikConnectEndpoint(before), hikConnectEndpoint(after), 'door.hikconnect.password', secretSet(after?.door?.hikconnect?.password), 'door.hikconnect.apiUrl: zmiana serwera Hik-Connect wymaga ponownego podania hasła (door.hikconnect.password)');
  return out;
}

function walk(v, p, depth) {
  if (depth > MAX_DEPTH) throw badPatch(p, 'zbyt głębokie zagnieżdżenie');
  if (Array.isArray(v)) {
    v.forEach((x, i) => walk(x, `${p}[${i}]`, depth + 1));
    return;
  }
  if (!isObj(v)) return;
  for (const k of Object.keys(v)) {
    const kp = p ? `${p}.${k}` : k;
    if (UNSAFE_KEYS.has(k)) throw badPatch(kp, 'niedozwolony klucz');
    if (k.startsWith('$')) {
      if (k === '$keep') {
        if (!isKeep(v)) throw badPatch(kp, 'oczekiwano dokładnie {"$keep": true}');
        continue;
      }
      if (k === '$remove') {
        const okPlace = /^(cameras|displays)\[\d+\]$/.test(p);
        const okShape = v.$remove === true && Object.keys(v).every((x) => x === 'id' || x === '$remove');
        if (!okPlace || !okShape) throw badPatch(kp, '"$remove": true jest dozwolone tylko jako {"id": …, "$remove": true} w cameras lub displays');
        continue;
      }
      throw badPatch(kp, 'nieznany znacznik');
    }
    walk(v[k], kp, depth + 1);
  }
}

// a $keep marker inside a value that replaces the current one refers to the same position there
function resolveMarkers(x, cur) {
  if (isKeep(x)) return cur === undefined ? DELETE : clone(cur);
  if (Array.isArray(x)) {
    return x.map((y, i) => {
      const r = resolveMarkers(y, Array.isArray(cur) ? cur[i] : undefined);
      return r === DELETE ? null : r;
    });
  }
  if (isObj(x)) {
    const o = {};
    for (const [k, v] of Object.entries(x)) {
      const r = resolveMarkers(v, isObj(cur) ? cur[k] : undefined);
      if (r !== DELETE) o[k] = r;
    }
    return o;
  }
  return x;
}

function mergeValue(cur, p) {
  if (isKeep(p)) return cur === undefined ? DELETE : clone(cur);
  if (p === null) return DELETE;
  if (Array.isArray(p)) return resolveMarkers(p, cur);
  if (isObj(p)) {
    const base = isObj(cur) ? clone(cur) : {};
    for (const [k, v] of Object.entries(p)) {
      const r = mergeValue(base[k], v);
      if (r === DELETE) delete base[k];
      else base[k] = r;
    }
    return base;
  }
  return p;
}

function effectiveId(key, el, i, cfg) {
  if (isObj(el) && typeof el.id === 'string' && el.id !== '') return el.id;
  if (key === 'cameras') return CAMERA_IDS[i] ?? null;
  const fromCfg = cfg && Array.isArray(cfg.displays) ? cfg.displays[i]?.id : null;
  return fromCfg || (isObj(el) ? DISPLAY_DEFAULT_IDS[el.type] ?? null : null);
}

function mergeById(key, raw, patchArr, cfg) {
  let base;
  let seeded = false;
  if (Array.isArray(raw[key])) base = clone(raw[key]);
  else if (key === 'displays' && isObj(raw.tv) && raw.tv.host) {
    // §12.4: without `displays` the tv block is the samsung display; keep its settings
    base = [{ ...clone(raw.tv), type: 'samsung-tizen', id: 'samsung', name: 'Samsung TV' }];
    seeded = true;
  } else base = [];
  const ids = base.map((el, i) => (seeded ? 'samsung' : effectiveId(key, el, i, cfg)));
  patchArr.forEach((pe, j) => {
    if (!isObj(pe) || typeof pe.id !== 'string' || pe.id === '') throw badPatch(`${key}[${j}]`, 'każdy element musi mieć tekstowe pole id');
    const idx = ids.indexOf(pe.id);
    if (pe.$remove === true) {
      if (idx >= 0) {
        base.splice(idx, 1);
        ids.splice(idx, 1);
      }
      return;
    }
    const merged = mergeValue(idx >= 0 ? base[idx] : undefined, pe);
    const el = merged === DELETE || !isObj(merged) ? {} : merged;
    el.id = pe.id;
    if (key === 'cameras' && pe.url === null) el.url = ''; // null = no camera in this slot
    if (idx >= 0) base[idx] = el;
    else {
      base.push(el);
      ids.push(pe.id);
    }
  });
  return base;
}

/**
 * Applies a checked patch to the raw config (a new object; `raw` is not changed).
 * @param {object} raw current file content
 * @param {object} patch
 * @param {object|null} cfg the normalized current config (to know default display ids), if valid
 */
export function mergePatch(raw, patch, cfg = null) {
  const out = isObj(raw) ? clone(raw) : {};
  for (const [k, pv] of Object.entries(patch)) {
    if ((k === 'cameras' || k === 'displays') && Array.isArray(pv)) {
      out[k] = mergeById(k, out, pv, cfg);
      continue;
    }
    const r = mergeValue(out[k], pv);
    if (r === DELETE) delete out[k];
    else out[k] = r;
  }
  return out;
}

const isSet = (v) => (typeof v === 'string' ? v !== '' : v !== null && v !== undefined);

/** §13.2.3 `secrets`: {"<path>": true|false} for every secret of a normalized config. */
export function secretFlags(cfg) {
  const s = {};
  for (const cam of cfg.cameras || []) s[`cameras.${cam.id}.url`] = isSet(cam.url);
  s['hikvision.password'] = isSet(cfg.hikvision?.password);
  s['gate.homebridgeUi.password'] = isSet(cfg.gate?.homebridgeUi?.password);
  s['gate.homebridgeUi.otp'] = isSet(cfg.gate?.homebridgeUi?.otp);
  s['gate.hap.pin'] = isSet(cfg.gate?.hap?.pin);
  (cfg.ring?.sources || []).forEach((src, i) => {
    if (src && src.type === 'mqtt') s[`ring.sources.${i}.password`] = isSet(src.password);
  });
  for (const d of cfg.displays || []) {
    if (!d) continue;
    if (Object.hasOwn(d, 'token')) s[`displays.${d.id}.token`] = isSet(d.token);
    if (d.type === 'webhook') s[`displays.${d.id}.url`] = isSet(d.url);
  }
  if (isObj(cfg.door?.http)) s['door.http.url'] = isSet(cfg.door.http.url);
  if (isObj(cfg.door?.hikconnect)) s['door.hikconnect.password'] = isSet(cfg.door.hikconnect.password);
  for (const cmd of ['open', 'close', 'toggle']) if (isObj(cfg.gate?.http?.[cmd])) s[`gate.http.${cmd}.url`] = isSet(cfg.gate.http[cmd].url);
  (cfg.notify?.onRing || []).forEach((a, i) => {
    if (isObj(a)) s[`notify.onRing.${i}.url`] = isSet(a.url);
  });
  return s;
}

// an HTTP action can carry credentials in its URL (path tokens such as a webhook id), headers and body
function maskAction(a) {
  if (!isObj(a)) return;
  if ('url' in a) a.url = null;
  if (isObj(a.headers)) for (const k of Object.keys(a.headers)) a.headers[k] = null;
  if (typeof a.body === 'string' && a.body !== '') a.body = null;
}

function redactStrings(v) {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map(redactStrings);
  if (isObj(v)) {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = redactStrings(x);
    return o;
  }
  return v;
}

/**
 * §13.2.3 `config`: the normalized config without server.token, client tokens and _meta, with every
 * secret value replaced by null, and every remaining string passed through the log redactor.
 * door.enabled / gate.enabled (hub 1.3.0) show their effective value (normalizeConfig keeps only false).
 */
export function maskConfig(cfg) {
  const c = clone(cfg);
  delete c._meta;
  for (const k of ['door', 'gate']) if (isObj(c[k])) c[k].enabled = deviceEnabled(c[k]);
  if (isObj(c.server)) delete c.server.token;
  if (Array.isArray(c.clients)) {
    c.clients = c.clients.map((cl) => {
      if (!isObj(cl)) return cl;
      const { token, ...rest } = cl;
      void token;
      return rest;
    });
  }
  for (const cam of c.cameras || []) if (isObj(cam)) cam.url = null;
  if (isObj(c.hikvision)) c.hikvision.password = null;
  if (isObj(c.door?.hikconnect)) c.door.hikconnect.password = null;
  if (isObj(c.gate?.homebridgeUi)) {
    c.gate.homebridgeUi.password = null;
    c.gate.homebridgeUi.otp = null;
  }
  if (isObj(c.gate?.hap)) c.gate.hap.pin = null;
  for (const src of c.ring?.sources || []) if (isObj(src) && 'password' in src) src.password = null;
  for (const d of c.displays || []) {
    if (!isObj(d)) continue;
    if ('token' in d) d.token = null;
    if (d.type === 'webhook') maskAction(d);
  }
  maskAction(c.door?.http);
  for (const cmd of ['open', 'close', 'toggle']) maskAction(c.gate?.http?.[cmd]);
  for (const a of c.notify?.onRing || []) maskAction(a);
  return redactStrings(c);
}

/** Top-level keys whose effective value differs (names only). */
export function changedSections(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  keys.delete('_meta');
  return [...keys].filter((k) => canonicalJson(a?.[k] ?? null) !== canonicalJson(b?.[k] ?? null)).sort();
}

function backupsOf(dir, base) {
  const prefix = `${base}.bak-`;
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)))
    .map((n) => ({ name: n, ms: Number(n.slice(prefix.length)) }))
    .sort((x, y) => y.ms - x.ms);
}

function writeExclusive(file, data, mode) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx', mode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(file, mode);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch { /* ignore */ }
    }
    try {
      fs.unlinkSync(file);
    } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Writes `raw` as pretty JSON to `file`: temp file (mode 0600) in the same directory, a copy of the
 * previous file as <name>.bak-<epochms> (mode 0600; only the newest `backups` are kept), then an
 * atomic rename. A symlinked config is written through to its target.
 * @returns {{file: string, backup: string|null}}
 */
export function writeConfigAtomic(file, raw, { backups = BACKUPS_KEPT, now = Date.now } = {}) {
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch { /* new file */ }
  const dir = path.dirname(target);
  const base = path.basename(target);
  const tmp = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  writeExclusive(tmp, JSON.stringify(raw, null, 2) + '\n', 0o600);
  let backup = null;
  try {
    let prev = null;
    try {
      prev = fs.readFileSync(target);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (prev) {
      let stamp = now();
      while (fs.existsSync(path.join(dir, `${base}.bak-${stamp}`))) stamp++;
      backup = path.join(dir, `${base}.bak-${stamp}`);
      writeExclusive(backup, prev, 0o600);
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch { /* ignore */ }
    throw err;
  }
  try {
    const dfd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch { /* not supported everywhere */ }
  for (const old of backupsOf(dir, base).slice(Math.max(0, backups))) {
    try {
      fs.unlinkSync(path.join(dir, old.name));
    } catch { /* ignore */ }
  }
  return { file: target, backup };
}

function problemsOf(err) {
  return (err && Array.isArray(err.problems) ? err.problems : ['nieznany błąd']).map((p) => redact(String(p)));
}

export class ConfigAdmin {
  /**
   * @param {object} o
   * @param {string} o.file config.json path
   * @param {string} [o.dir] config directory (default: dirname of file)
   * @param {object} [o.cfg] the normalized config the hub runs with (loadedRevision)
   * @param {object} [o.log]
   * @param {number} [o.backups] backups kept (5)
   */
  constructor({ file, dir, cfg = null, log = silentLog, backups = BACKUPS_KEPT, now = Date.now } = {}) {
    if (!file) throw new Error('ConfigAdmin needs file');
    this.file = path.resolve(file);
    this.dir = path.resolve(dir || path.dirname(this.file));
    this.log = log;
    this.backups = backups;
    this.now = now;
    this.loadedRevision = cfg ? configRevision(cfg) : null;
    this._queue = Promise.resolve();
  }

  /** Current file: { raw, cfg|null, revision|null, problems|null }; throws ConfigError when unreadable. */
  _current() {
    const { raw } = readConfigFile(this.file);
    if (!isObj(raw)) throw new ConfigError(['konfiguracja: oczekiwano obiektu JSON']);
    try {
      const cfg = normalizeConfig(raw, { dir: this.dir });
      return { raw, cfg, revision: configRevision(cfg), problems: null };
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      return { raw, cfg: null, revision: null, problems: err.problems };
    }
  }

  read() {
    let cur;
    try {
      cur = this._current();
    } catch (err) {
      return { status: 500, body: { error: 'config-unreadable', problems: problemsOf(err) } };
    }
    if (!cur.cfg) return { status: 500, body: { error: 'config-invalid', problems: problemsOf({ problems: cur.problems }) } };
    try {
      registerConfigSecrets(cur.cfg); // values edited on disk since the start are masked too
    } catch { /* best effort */ }
    const meta = isObj(cur.raw._meta) ? cur.raw._meta : {};
    return {
      status: 200,
      body: {
        revision: cur.revision,
        source: typeof meta.source === 'string' ? sanitizeLabel(meta.source) : null,
        updatedAt: Number.isFinite(meta.updatedAt) ? meta.updatedAt : null,
        config: maskConfig(cur.cfg),
        secrets: secretFlags(cur.cfg),
        loadedRevision: this.loadedRevision,
        restartPending: this.loadedRevision !== null && cur.revision !== this.loadedRevision,
      },
    };
  }

  /** PUT /api/admin/config; never rejects. `by` is the requester (action source) for the log. */
  apply(opts = {}) {
    const run = this._queue.then(() => this._apply(opts));
    this._queue = run.catch(() => {});
    return run;
  }

  _apply({ patch, source, baseRevision, dryRun, by = 'api' } = {}) {
    try {
      if (dryRun !== undefined && dryRun !== null && typeof dryRun !== 'boolean') {
        return { status: 400, body: { error: 'bad-request', field: 'dryRun' } };
      }
      if (baseRevision !== undefined && baseRevision !== null && typeof baseRevision !== 'string') {
        return { status: 400, body: { error: 'bad-request', field: 'baseRevision' } };
      }
      if (source !== undefined && source !== null && typeof source !== 'string') {
        return { status: 400, body: { error: 'bad-request', field: 'source' } };
      }
      const src = sanitizeLabel(source ?? '', 64) || 'api';
      try {
        checkPatch(patch);
      } catch (err) {
        if (err instanceof PatchError) return { status: 400, body: err.body };
        throw err;
      }
      let cur;
      try {
        cur = this._current();
      } catch (err) {
        if (err instanceof ConfigError) return { status: 500, body: { error: 'config-unreadable', problems: problemsOf(err) } };
        throw err;
      }
      if (typeof baseRevision === 'string' && baseRevision !== cur.revision) {
        return { status: 409, body: { error: 'conflict', revision: cur.revision } };
      }
      let merged;
      try {
        merged = mergePatch(cur.raw, patch, cur.cfg);
      } catch (err) {
        if (err instanceof PatchError) return { status: 400, body: err.body };
        throw err;
      }
      const urlProblems = apiCameraUrlProblems(patch);
      if (urlProblems.length) return { status: 422, body: { error: 'invalid-config', problems: urlProblems } };
      let next;
      try {
        next = normalizeConfig(merged, { dir: this.dir });
      } catch (err) {
        if (err instanceof ConfigError) return { status: 422, body: { error: 'invalid-config', problems: problemsOf(err) } };
        throw err;
      }
      const moved = credentialMoveProblems(cur.cfg || cur.raw, next, patch);
      if (moved.length) return { status: 422, body: { error: 'invalid-config', problems: moved } };
      try {
        registerConfigSecrets(next);
      } catch { /* best effort */ }
      const revision = configRevision(next);
      const changed = revision !== cur.revision;
      const sections = changedSections(cur.cfg, next);
      if (dryRun === true) return { status: 200, body: { ok: true, revision, changed, sections } };
      if (!changed) return { status: 200, body: { ok: true, revision, unchanged: true } };
      merged._meta = { revision, source: src, updatedAt: this.now() };
      try {
        writeConfigAtomic(this.file, merged, { backups: this.backups, now: this.now });
      } catch (err) {
        this.log.error(`zapis konfiguracji nieudany (${err && err.code ? err.code : 'błąd'})`);
        return { status: 500, body: { error: 'write-failed' } };
      }
      this.log.info(
        `Konfiguracja zapisana (źródło: ${src}, ${redact(String(by))}): rewizja ${cur.revision || '—'} → ${revision}; zmienione: ${sections.join(', ') || '—'}`,
      );
      return { status: 200, body: { ok: true, revision, sections }, restart: true, source: src };
    } catch (err) {
      this.log.error(`konfiguracja (admin): ${redact(err && err.message ? err.message : String(err))}`);
      return { status: 500, body: { error: 'internal' } };
    }
  }
}
