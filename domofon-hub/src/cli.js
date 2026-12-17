#!/usr/bin/env node
// Domofon command line tool (DESIGN.md §8, §12.1, §12.2, §12.6).
//
//   node src/cli.js <command> [arguments] [--config <path>] [--hub <url>]
//
// Every message is Polish. No command ever prints a secret: tokens, passwords, PINs and camera
// URLs (which carry passwords) are typed with hidden input, never shown as defaults, and every
// printed line also goes through the log redactor (log.redact) as a second line of defence.
//
// Config path: --config, else $DOMOFON_CONFIG, else ./config/config.json when it exists in the
// current directory, else <domofon>/config/config.json next to server/ (DESIGN §11 [D]). In Docker
// $DOMOFON_CONFIG=/config/config.json.
//
// Commands that talk to the running hub (status, ring, pair, clients, healthz, status-page) use
// http://127.0.0.1:<server.port> (or server.bind when it is a specific address) with the admin
// token server.token, or the URL given with --hub.
//
// `hikconnect [--force]` (§5.7) does not talk to the hub: it uses the hub's config and state file
// (<config dir>/state/hikconnect.json, atomic writes, re-read before every step), so it works while
// the hub runs and the hub picks up its session or cleared latch.
//
// Exit codes: 0 ok, 1 a check or request failed, 2 usage or configuration error, 130 interrupted.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  loadConfig,
  normalizeConfig,
  ConfigError,
  generateToken,
  tokenProblem,
  stripJsonComments,
  registerConfigSecrets,
  SCOPES,
  ENCODERS,
  GATE_MODES,
  CLIENT_ID_RE,
  VERSION,
  ringSourceWarning,
  deviceEnabled,
} from './config.js';
import { redact, registerSecret, silentLog } from './log.js';
import { httpRequest } from './integrations/digest.js';
import { Hikvision, HIK_AUTH_FAILED_MSG } from './integrations/hikvision.js';
import { HomebridgeUiGate } from './integrations/gate-homebridge-ui.js';
import { createGate, createDoor } from './integrations/index.js';
import { maskAccount, parseLockId } from './integrations/hikconnect.js';
import { SamsungTv } from './integrations/samsung-tv.js';
import { createDisplay } from './integrations/displays.js';
import { trackChild } from './mosaic/camera.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** <domofon>/config/config.json (in Docker /app/src/../../config = /config). */
export const REPO_CONFIG = path.resolve(HERE, '..', '..', 'config', 'config.json');
export const LAUNCH_LABEL = 'pl.domofon.hub';
export const TV_CLIENT = Object.freeze({
  id: 'samsung-tv',
  name: 'Samsung TV',
  kind: 'tizen',
  scopes: Object.freeze(['view', 'control']),
});
export const DEFAULT_CAMERAS = Object.freeze([
  Object.freeze({ id: 'furtka', name: 'Furtka' }),
  Object.freeze({ id: 'brama', name: 'Brama wjazdowa' }),
  Object.freeze({ id: 'drzwi', name: 'Drzwi wejściowe' }),
]);
const HOST_RE = /^[A-Za-z0-9.-]+$|^\[[0-9A-Fa-f:]+\]$/;
const PIN_RE = /^\d{3}-\d{2}-\d{3}$/;
const PAIR_CODE_RE = /^\d{6}$/;
const AUTH_CODES = new Set(['AUTH', 'NO_CHALLENGE']);
const PLACEHOLDER_RE = /ZMIEN/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

export class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

// ------------------------------------------------------------------------------------------------
// Arguments

const VALUE_OPTS = new Set(['config', 'out', 'scopes', 'hub', 'interval', 'endpoint', 'client', 'wait', 'url', 'user']);
const FLAG_OPTS = new Set(['help', 'force']);

/** Parses argv into { cmd, args, opts }. Throws CliError (exit 2) on unknown options. */
export function parseCliArgs(argv) {
  const args = [];
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === '-h') {
      opts.help = true;
      continue;
    }
    if (a === '-c') {
      if (argv[i + 1] === undefined) throw new CliError('Opcja -c wymaga ścieżki do pliku konfiguracji', 2);
      opts.config = String(argv[++i]);
      continue;
    }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (VALUE_OPTS.has(name)) {
        let v;
        if (eq > 0) v = a.slice(eq + 1);
        else {
          v = argv[i + 1];
          if (v === undefined || String(v).startsWith('--')) throw new CliError(`Opcja --${name} wymaga wartości`, 2);
          i++;
        }
        opts[name] = String(v);
      } else if (FLAG_OPTS.has(name)) {
        opts[name] = true;
      } else {
        throw new CliError(`Nieznana opcja: --${name} (pomoc: node src/cli.js help)`, 2);
      }
      continue;
    }
    args.push(a);
  }
  return { cmd: args[0] || null, args: args.slice(1), opts };
}

/** --config, $DOMOFON_CONFIG, ./config/config.json if it exists, else <domofon>/config/config.json. */
export function resolveCliConfigPath(opt, env = process.env, cwd = process.cwd()) {
  if (opt) return path.resolve(cwd, opt);
  if (env.DOMOFON_CONFIG) return path.resolve(cwd, env.DOMOFON_CONFIG);
  const local = path.resolve(cwd, 'config', 'config.json');
  if (fs.existsSync(local)) return local;
  return REPO_CONFIG;
}

// ------------------------------------------------------------------------------------------------
// Pure helpers (exported for tests)

/** Local base URL of the running hub: 127.0.0.1 for a wildcard bind, otherwise the bind address. */
export function hubBaseUrl(server = {}) {
  const port = Number.isInteger(server.port) ? server.port : 8090;
  let host = typeof server.bind === 'string' ? server.bind.trim() : '';
  if (!host || ['0.0.0.0', '::', '::0', '[::]'].includes(host)) host = '127.0.0.1';
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  return `http://${host}:${port}`;
}

/** The first non-internal IPv4 address, preferring en0…/eth0… over VM bridges and VPN tunnels. */
export function lanIPv4(ifaces = os.networkInterfaces()) {
  const cands = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && !String(a.address).startsWith('169.254.')) {
        cands.push({ name, address: a.address });
      }
    }
  }
  const rank = (n) =>
    /^en\d/.test(n) ? 0 : /^(eth|wl|wlan)\d*/.test(n) ? 1 : /^(bridge|utun|vmnet|docker|br-|veth|vboxnet|llw|awdl|tun|tap)/.test(n) ? 3 : 2;
  cands.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, 'en', { numeric: true }));
  return cands.length ? cands[0].address : '127.0.0.1';
}

/** A camera URL described without credentials, path or query (both may carry passwords). */
export function describeCameraUrl(url) {
  const s = String(url || '').trim();
  if (!s) return 'brak';
  if (s.startsWith('lavfi:')) return 'lavfi (obraz testowy)';
  if (s.startsWith('file:')) return `plik ${path.basename(s.slice(5))}`;
  try {
    const u = new URL(s);
    const cred = u.username || u.password ? ', z loginem i hasłem' : '';
    return `${u.protocol}//${u.host}/…${cred}`;
  } catch {
    return 'ustawiony';
  }
}

/** True when a camera URL looks like a main (full resolution) stream rather than a substream. */
export function looksLikeMainStream(url) {
  const s = String(url || '');
  return /\/Streaming\/Channels\/\d*01\b/i.test(s) || /[?&]subtype=0\b/i.test(s);
}

/** Splits an ffmpeg-style argument string, honouring "…" and '…' quoting. */
export function splitArgs(s) {
  const out = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (const ch of String(s || '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

/** The input URL after -i in a Camera-ffmpeg videoConfig.source, plus -rtsp_transport if given. */
export function extractInputUrl(source) {
  const t = splitArgs(source);
  let transport = null;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '-rtsp_transport' && t[i + 1]) transport = t[i + 1];
    if (t[i] === '-i' && t[i + 1]) return { url: t[i + 1], transport };
  }
  return null;
}

/** ffprobe argv for one camera (never through a shell). */
export function ffprobeArgs(cam) {
  const url = String(cam.url || '');
  const base = ['-v', 'error', '-hide_banner'];
  const tail = ['-show_streams', '-select_streams', 'v:0', '-of', 'json'];
  if (url.startsWith('lavfi:')) return [...base, '-f', 'lavfi', ...tail, '-i', url.slice('lavfi:'.length)];
  if (url.startsWith('file:')) return [...base, ...tail, '-i', url.slice('file:'.length)];
  if (/^rtsps?:/i.test(url)) return [...base, '-rtsp_transport', cam.transport || 'tcp', '-timeout', '10000000', ...tail, '-i', url];
  return [...base, ...tail, '-i', url];
}

/** ffprobe next to the configured ffmpeg, else mosaic.ffprobePath, else "ffprobe" from PATH. */
export function ffprobePathFor(mosaic = {}) {
  if (typeof mosaic.ffprobePath === 'string' && mosaic.ffprobePath) return mosaic.ffprobePath;
  const ff = typeof mosaic.ffmpegPath === 'string' ? mosaic.ffmpegPath : 'ffmpeg';
  if (ff.includes('/') && path.basename(ff) === 'ffmpeg') return path.join(path.dirname(ff), 'ffprobe');
  return 'ffprobe';
}

function jsLiteral(s) {
  return JSON.stringify(String(s))
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/</g, '\\u003c');
}

/** tv-app/js/config.js content (ES5, same shape as js/config.example.js, trailing newline). */
export function formatTvConfig(server, token) {
  return (
    '/* Wygenerowane przez server/src/cli.js tv-config. Zawiera token huba – nie udostępniaj i nie commituj. */\n' +
    `window.DOMOFON = {server: ${jsLiteral(server)}, token: ${jsLiteral(token)}};\n`
  );
}

/** A token that passes tokenProblem() and is not in `used`. */
export function uniqueToken(used) {
  for (;;) {
    const t = generateToken();
    if (!tokenProblem(t) && !used.has(t)) return t;
  }
}

function allTokens(raw) {
  const used = new Set();
  if (raw && isObj(raw.server) && typeof raw.server.token === 'string') used.add(raw.server.token);
  if (raw && Array.isArray(raw.clients)) for (const c of raw.clients) if (isObj(c) && typeof c.token === 'string') used.add(c.token);
  return used;
}

/**
 * Makes sure raw.clients holds the Samsung TV client (id samsung-tv, kind tizen, scopes
 * view+control) with a valid token of its own. Mutates raw. Returns {client, created}.
 */
export function ensureTvClient(raw) {
  if (raw.clients === undefined || raw.clients === null) raw.clients = [];
  if (!Array.isArray(raw.clients)) throw new ConfigError(['clients: oczekiwano listy klientów [{id, name, kind, token, scopes}]']);
  const found = raw.clients.find((c) => isObj(c) && c.id === TV_CLIENT.id);
  if (found) {
    const p = tokenProblem(found.token);
    if (p) {
      throw new ConfigError([
        `clients[„${TV_CLIENT.id}”].token: ${p} – usuń ten wpis z config.json, a tv-config utworzy go od nowa`,
      ]);
    }
    if (isObj(raw.server) && found.token === raw.server.token) {
      throw new ConfigError([`clients[„${TV_CLIENT.id}”].token: token musi być inny niż server.token`]);
    }
    registerSecret(found.token);
    return { client: found, created: false };
  }
  const client = {
    id: TV_CLIENT.id,
    name: TV_CLIENT.name,
    kind: TV_CLIENT.kind,
    token: uniqueToken(allTokens(raw)),
    scopes: [...TV_CLIENT.scopes],
  };
  registerSecret(client.token);
  raw.clients.push(client);
  return { client, created: true };
}

const TOP_ORDER = ['server', 'cameras', 'mosaic', 'hikvision', 'door', 'gate', 'ring', 'tv', 'displays', 'notify', 'ui', 'clients', 'discovery', 'host', 'portal'];

/** Copy of raw with the top-level keys in the documented order (unknown keys last). */
export function orderConfig(raw) {
  const out = {};
  for (const k of TOP_ORDER) if (Object.hasOwn(raw, k)) out[k] = raw[k];
  for (const k of Object.keys(raw)) if (!Object.hasOwn(out, k)) out[k] = raw[k];
  return out;
}

function jsonWhere(text, err) {
  const msg = String(err && err.message);
  let m = /line (\d+) column (\d+)/.exec(msg);
  if (m) return `wiersz ${m[1]}, kolumna ${m[2]}`;
  m = /position (\d+)/.exec(msg);
  if (m) {
    const before = text.slice(0, Number(m[1]));
    return `wiersz ${before.split('\n').length}, kolumna ${Number(m[1]) - before.lastIndexOf('\n')}`;
  }
  return 'nieznane miejsce';
}

/** Reads config.json without validating it. Never echoes file content in errors. */
export function readRawConfig(file, { mustExist = true } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' && !mustExist) return { file, dir: path.dirname(file), raw: null, exists: false, hadComments: false };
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
    throw new ConfigError([`plik ${file} nie jest poprawnym JSON (${jsonWhere(stripped, err)})`]);
  }
  if (!isObj(raw)) throw new ConfigError([`plik ${file}: oczekiwano obiektu JSON`]);
  try {
    registerConfigSecrets(raw);
  } catch { /* partially invalid shapes: best effort */ }
  return { file, dir: path.dirname(file), raw, exists: true, hadComments: stripped !== text };
}

/** Writes a file through a temp file in the same directory and rename; final mode `mode`. */
export function writeFileAtomic(file, text, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch { /* ignore */ }
    }
    try {
      fs.unlinkSync(tmp);
    } catch { /* ignore */ }
    throw err;
  }
}

function writeConfigFile(ctx, file, raw, hadComments) {
  // §13.2.4: a config managed through PUT /api/admin/config carries _meta {revision, source,
  // updatedAt}; after an edit here the source is the CLI (the hub recomputes the revision itself)
  if (isObj(raw._meta)) {
    raw._meta = { ...raw._meta, source: 'cli', updatedAt: Date.now() };
    delete raw._meta.revision;
  }
  try {
    writeFileAtomic(file, JSON.stringify(orderConfig(raw), null, 2) + '\n', 0o600);
  } catch (err) {
    if (err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'EROFS') {
      throw new CliError(
        `Brak uprawnień do zapisu w ${path.dirname(file)}. W Dockerze katalog config musi należeć do użytkownika node: sudo chown -R 1000:1000 config`,
        1,
      );
    }
    throw err;
  }
  if (hadComments) ctx.out('Uwaga: komentarze z config.json zostały usunięte przy zapisie.');
}

function parseJsonSafe(buf) {
  try {
    return JSON.parse(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf));
  } catch {
    return null;
  }
}

const pad2 = (n) => String(n).padStart(2, '0');
export function fmtTime(ms = Date.now()) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
export function fmtDateTime(ms) {
  if (!Number.isFinite(ms)) return 'nigdy';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function fmtAgo(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '?';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} godz. ${m % 60} min`;
}
const cleanIp = (ip) => String(ip || '?').replace(/^::ffff:/, '');

const GATE_STATE_PL = {
  open: 'otwarta',
  closed: 'zamknięta',
  opening: 'otwiera się',
  closing: 'zamyka się',
  stopped: 'zatrzymana',
  unknown: 'nieznany',
};
const CAMERA_STATE_PL = {
  live: 'obraz na żywo',
  connecting: 'łączenie…',
  stale: 'brak świeżego obrazu',
  offline: 'brak połączenia',
  idle: 'czeka (mozaika zatrzymana)',
  disabled: 'nie skonfigurowano',
};
const CALL_STATE_PL = { idle: 'spoczynek', ring: 'DZWONI', oncall: 'rozmowa', onCall: 'rozmowa', unknown: 'nieznany' };
// §5.7 Hik-Connect door status
const HC_STATUS_PL = {
  ok: 'połączono',
  error: 'błąd',
  latched: 'logowanie wstrzymane',
  backoff: 'przerwa po błędzie',
  unknown: 'jeszcze nie sprawdzono',
};
const PAIR_STATE_PL = { pending: 'oczekuje', approved: 'zatwierdzona', rejected: 'odrzucona', expired: 'wygasła' };
// §13.2.2 portal-attach states
const ATTACH_STATE_PL = {
  attached: 'kontener mostka podłączony',
  waiting: 'czeka na Dockera',
  'no-container': 'brak działającego kontenera (usługa Domofon w Portalu nie działa?)',
  error: 'błąd',
  stopped: 'zatrzymany',
};

function table(rows, header) {
  const all = [header, ...rows];
  const w = header.map((_, i) => Math.max(...all.map((r) => String(r[i] ?? '').length)));
  return all.map((r) => '  ' + r.map((c, i) => String(c ?? '').padEnd(w[i])).join('  ').trimEnd());
}

// ------------------------------------------------------------------------------------------------
// Prompter: works in a terminal (input hidden for secrets) and with piped stdin (tests, scripts)

export class Prompter {
  constructor({ input = process.stdin, output = process.stdout, onInterrupt } = {}) {
    this.input = input;
    this.output = output;
    this.terminal = !!input.isTTY;
    this.muted = false;
    this.lines = [];
    this.waiters = [];
    this.closed = false;
    const self = this;
    this.echo = new Writable({
      write(chunk, enc, cb) {
        if (!self.muted) output.write(chunk);
        cb();
      },
    });
    // historySize 0: hidden answers never land in the up-arrow history
    this.rl = readline.createInterface({ input, output: this.echo, terminal: this.terminal, historySize: 0 });
    this.rl.on('line', (line) => {
      const w = this.waiters.shift();
      if (w) w(line);
      else this.lines.push(line);
    });
    this.rl.on('close', () => {
      this.closed = true;
      for (const w of this.waiters.splice(0)) w(null);
    });
    this.rl.on('SIGINT', () => {
      this.muted = false;
      output.write('\nPrzerwano – nic nie zapisano.\n');
      this.close();
      if (onInterrupt) onInterrupt();
      else process.exit(130);
    });
  }

  /** Resolves to the typed line, or null at end of input. */
  async ask(question, { hidden = false } = {}) {
    const q = redact(question);
    if (this.terminal && !hidden) {
      this.rl.setPrompt(q);
      this.rl.prompt();
    } else {
      this.output.write(q);
      if (this.terminal) {
        this.rl.setPrompt('');
        this.muted = true;
      }
    }
    let line;
    if (this.lines.length) line = this.lines.shift();
    else if (this.closed) line = null;
    else line = await new Promise((resolve) => this.waiters.push(resolve));
    if (this.terminal && hidden) {
      this.muted = false;
      this.output.write('\n');
    } else if (!this.terminal) {
      this.output.write('\n');
    }
    return line === null ? null : String(line).trim();
  }

  close() {
    if (this._closedByUs) return;
    this._closedByUs = true;
    this.muted = false;
    try {
      this.rl.close();
    } catch { /* ignore */ }
  }
}

/** Higher-level questions with defaults and validation (shared by setup and the Homebridge commands). */
function questions(ctx) {
  // lazy: a command that ends up asking nothing never touches stdin
  const P = { ask: (q, o) => ctx.prompter().ask(q, o) };
  const MAX_TRIES = 5;
  const bad = (why) => ctx.out(`  Nieprawidłowa wartość: ${why} – spróbuj ponownie.`);
  return {
    async text(label, def = '', { validate, required = false } = {}) {
      const d = def === null || def === undefined ? '' : String(def);
      for (let i = 0; i < MAX_TRIES; i++) {
        const a = await P.ask(d ? `${label} [${d}]: ` : `${label}: `);
        if (a === null) return d;
        const v = a === '' ? d : a;
        if (required && !v) {
          bad('ta wartość jest wymagana');
          continue;
        }
        const p = validate && v ? validate(v) : null;
        if (p) {
          bad(p);
          continue;
        }
        return v;
      }
      return d;
    },
    /** Hidden. Returns null to keep the current value, '' for "-" (clear), or the typed value. */
    async secret(label, { current = false, describe = null, validate, dashClears = false, noun = 'ukryte' } = {}) {
      let hint = '';
      if (describe) hint = ` [obecny: ${describe} – Enter zachowuje${dashClears ? ', „-” = brak' : ''}]`;
      else if (current) hint = ' [Enter = bez zmian]';
      else if (dashClears) hint = ' [„-” = brak]';
      for (let i = 0; i < MAX_TRIES; i++) {
        const a = await P.ask(`${label} (${noun})${hint}: `, { hidden: true });
        if (a === null || a === '') return null;
        if (dashClears && a === '-') return '';
        const p = validate ? validate(a) : null;
        if (p) {
          bad(p);
          continue;
        }
        registerSecret(a);
        return a;
      }
      return null;
    },
    async yesNo(label, def) {
      for (let i = 0; i < MAX_TRIES; i++) {
        const a = await P.ask(`${label} ${def ? '[T/n]' : '[t/N]'}: `);
        if (a === null || a === '') return !!def;
        if (/^(t|tak|y|yes)$/i.test(a)) return true;
        if (/^(n|nie|no)$/i.test(a)) return false;
        bad('odpowiedz t (tak) lub n (nie)');
      }
      return !!def;
    },
    async choice(label, list, def) {
      for (let i = 0; i < MAX_TRIES; i++) {
        const a = await P.ask(`${label} (${list.join(' / ')}) [${def}]: `);
        if (a === null || a === '') return def;
        const v = list.find((x) => x.toLowerCase() === a.toLowerCase());
        if (v) return v;
        bad(`dozwolone: ${list.join(', ')}`);
      }
      return def;
    },
    /** Integer min–max; Enter gives the default (or null with allowEmpty and no default). */
    async int(label, def, min, max, { allowEmpty = false } = {}) {
      const d = Number.isInteger(def) ? def : null;
      for (let i = 0; i < MAX_TRIES; i++) {
        const a = await P.ask(d !== null ? `${label} [${d}]: ` : `${label}: `);
        if (a === null) return d;
        if (a === '' && (d !== null || allowEmpty)) return d;
        const n = Number(a);
        if (a !== '' && Number.isInteger(n) && n >= min && n <= max) return n;
        bad(`podaj liczbę całkowitą ${min}–${max}`);
      }
      return d;
    },
  };
}

const hostCheck = (v) => (HOST_RE.test(v) ? null : 'podaj sam adres IP lub nazwę hosta (bez http://)');
const httpUrlCheck = (v) => (/^https?:\/\/[^\s/?#]+/i.test(v) ? null : 'podaj adres zaczynający się od http:// lub https://');
const pinCheck = (v) => (PIN_RE.test(v) ? null : 'PIN ma postać 123-45-678');
function cameraUrlCheck(v) {
  if (v === '' || v === '-') return null;
  if (/^rtsps?:\/\/\S+$/i.test(v) || /^https?:\/\/\S+$/i.test(v) || /^lavfi:.+/.test(v) || /^file:.+/.test(v)) return null;
  return 'dozwolone adresy rtsp://, rtsps://, http(s)://, lavfi:<filtr> albo file:<ścieżka>';
}

// ------------------------------------------------------------------------------------------------
// Context

function createContext(io, parsed) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const env = io.env || process.env;
  const ctx = {
    stdin: io.stdin || process.stdin,
    /** Test hook: Hik-Connect client options (e.g. insecureLoopback for the mock); never set by runCli. */
    hikconnect: io.hikconnect && typeof io.hikconnect === 'object' ? io.hikconnect : null,
    stdout,
    stderr,
    env,
    platform: env.DOMOFON_CLI_PLATFORM || io.platform || process.platform,
    arch: env.DOMOFON_CLI_ARCH || io.arch || process.arch,
    cmd: parsed.cmd,
    args: parsed.args,
    opts: parsed.opts,
    configPath: resolveCliConfigPath(parsed.opts.config, env, io.cwd || process.cwd()),
    out: (s = '') => stdout.write(redact(String(s)) + '\n'),
    /** Constant help text only (no runtime values): printed without redaction. */
    outRaw: (s = '') => stdout.write(String(s) + '\n'),
    err: (s = '') => stderr.write(redact(String(s)) + '\n'),
    _prompter: null,
    prompter() {
      if (!ctx._prompter) ctx._prompter = new Prompter({ input: ctx.stdin, output: stdout, onInterrupt: io.onInterrupt });
      return ctx._prompter;
    },
    close() {
      if (ctx._prompter) ctx._prompter.close();
    },
  };
  return ctx;
}

function restartHint(ctx) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : '$(id -u)';
  if (ctx.platform === 'darwin') return `launchctl kickstart -k gui/${uid}/${LAUNCH_LABEL}  (albo ponownie tools/mac/install.sh)`;
  return 'docker compose restart  (w katalogu domofon)';
}

// ------------------------------------------------------------------------------------------------
// Talking to the running hub

function hubAccess(ctx) {
  const { raw } = readRawConfig(ctx.configPath);
  const server = isObj(raw.server) ? raw.server : {};
  const token = server.token;
  if (tokenProblem(token)) {
    throw new CliError('W config.json brakuje poprawnego server.token – wygeneruj go: node src/cli.js token', 2);
  }
  registerSecret(token);
  let base;
  if (ctx.opts.hub) {
    if (!/^https?:\/\/[^\s/?#]+/i.test(ctx.opts.hub)) throw new CliError('Opcja --hub wymaga adresu http://host:port', 2);
    base = ctx.opts.hub.replace(/\/+$/, '');
  } else {
    const port = server.port === undefined || server.port === null ? 8090 : Number(server.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new CliError('server.port w config.json nie wskazuje stałego portu – podaj adres huba: --hub http://127.0.0.1:<port>', 2);
    }
    base = hubBaseUrl({ port, bind: server.bind });
  }
  return { base, token };
}

async function hubCall(ctx, access, method, p, body, { auth = true, timeoutMs = 8000 } = {}) {
  const headers = { Accept: 'application/json' };
  if (auth) headers['X-Domofon-Token'] = access.token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let r;
  try {
    r = await httpRequest({
      method,
      url: access.base + p,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      timeoutMs,
    });
  } catch (err) {
    const why = err && err.code === 'TIMEOUT' ? 'przekroczony czas odpowiedzi' : 'brak połączenia';
    throw new CliError(
      `Hub nie odpowiada pod adresem ${access.base} (${why}). Czy działa? Mac: tools/mac/status.sh · Docker: docker compose ps`,
      1,
    );
  }
  const json = parseJsonSafe(r.body);
  if (auth && r.status === 401) {
    throw new CliError(
      `Hub odrzucił token administratora z ${ctx.configPath} (server.token). Jeśli token został zmieniony, zrestartuj hub: ${restartHint(ctx)}`,
      1,
    );
  }
  if (auth && r.status === 403) throw new CliError('Token z server.token nie ma uprawnień administratora.', 1);
  return { status: r.status, json: json || {} };
}

async function hubIsUp(base) {
  try {
    const r = await httpRequest({ method: 'GET', url: `${base}/healthz`, timeoutMs: 1500 });
    const j = parseJsonSafe(r.body);
    return r.status === 200 && j && j.ok ? j : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------
// Commands

const HELP = `Domofon – narzędzie konfiguracyjne (wersja ${VERSION})

Użycie: node src/cli.js <polecenie> [opcje] [--config <ścieżka>]

Konfiguracja:
  setup                          kreator konfiguracji (hasła i adresy kamer wpisuje się bez podglądu)
  token [--client <id>]          nowy token administratora (albo klienta z config.json); nie jest wyświetlany
  validate                       sprawdza poprawność config.json (bez łączenia z urządzeniami)
  tv-config --out <plik>         plik js/config.js dla aplikacji TV (tworzy klienta samsung-tv)
  homebridge-accessories         lista akcesoriów Homebridge (nazwa, typ, stan) – do wyboru bramy
  homebridge-import-cameras      przepisuje adresy kamer z wtyczki Camera-ffmpeg w Homebridge

Testy urządzeń (niczego nie przełączają):
  check                          kamery (ffprobe), domofon, brama, telewizor i hub
  watch-ring [--interval <ms>]   zmiany stanu domofonu na żywo – test prawdziwego przycisku (Ctrl+C kończy)

Działający hub:
  status                         stan huba (kamery, dzwonek, furtka, brama, wyświetlacze, proces, Portal Usług)
  ring                           testowy dzwonek (POST /api/ring)
  pair list                      prośby o sparowanie czekające na zatwierdzenie
  pair approve <kod> [--scopes view,control]
                                 zatwierdza urządzenie po 6-cyfrowym kodzie z jego ekranu
                                 (most Portalu Usług: --scopes admin)
  pair reject <kod>              odrzuca prośbę
  clients [list]                 klienci huba (bez tokenów)
  clients revoke <id>            odwołuje dostęp sparowanego urządzenia
  status-page                    otwiera stronę stanu huba w przeglądarce (macOS)
  healthz [--wait <s>]           czy hub odpowiada (dla skryptów)

Furtka przez Hik-Connect (chmura):
  hikconnect [--force]           logowanie do Hik-Connect i lista zamków na koncie (niczego nie otwiera);
                                 --force zdejmuje blokadę po odrzuconym logowaniu i próbuje raz

Opcje:
  --config <ścieżka>   plik konfiguracji (domyślnie $DOMOFON_CONFIG, ./config/config.json
                       albo domofon/config/config.json)
  --hub <url>          adres działającego huba (domyślnie http://127.0.0.1:<server.port>)

Uprawnienia klientów (--scopes): ${SCOPES.join(', ')}
`;

async function cmdHelp(ctx) {
  ctx.stdout.write(HELP);
  return 0;
}

// ---------------------------------------------------------------- setup

async function cmdSetup(ctx) {
  const file = ctx.configPath;
  const prev = readRawConfig(file, { mustExist: false });
  const dir = path.dirname(file);
  const raw = prev.raw ? structuredClone(prev.raw) : {};
  const q = questions(ctx);
  const section = (title) => ctx.out(`\n== ${title} ==`);

  ctx.out('Kreator konfiguracji Domofonu');
  ctx.out(`Plik: ${file}${prev.exists ? ' (istnieje – Enter zachowuje obecne wartości)' : ' (zostanie utworzony)'}`);
  ctx.out('Hasła, PIN i adresy kamer wpisujesz bez podglądu – na ekranie nic się nie pojawia.');

  // ---- TV
  section('Telewizor Samsung');
  const disp = Array.isArray(raw.displays) ? raw.displays.find((d) => isObj(d) && d.type === 'samsung-tizen') : null;
  if (!disp && !isObj(raw.tv)) raw.tv = {};
  const tvTarget = disp || raw.tv;
  const tvHost = await q.text('Adres IP telewizora (puste = bez telewizora)', tvTarget.host || '', { validate: hostCheck });
  if (disp && !tvHost) ctx.out('  Wyświetlacz samsung-tizen z listy „displays” zostaje bez zmian (usuń go ręcznie, jeśli trzeba).');
  else tvTarget.host = tvHost || null;

  // ---- cameras
  section('Kamery');
  ctx.out('Podaj adresy podstrumieni (mniejsza rozdzielczość = mniej pracy dla procesora), np.:');
  ctx.outRaw('  Hikvision:  rtsp://użytkownik:hasło@IP:554/Streaming/Channels/102');
  ctx.outRaw('  Imou/Dahua: rtsp://admin:hasło@IP:554/cam/realmonitor?channel=1&subtype=1');
  ctx.outRaw('  „-” = brak kamery w tym miejscu, Enter = bez zmian.');
  const oldCams = Array.isArray(raw.cameras) ? raw.cameras : [];
  const cams = DEFAULT_CAMERAS.map((def, i) => {
    const c = isObj(oldCams[i]) ? oldCams[i] : {};
    return { ...c, id: c.id || def.id, name: c.name || def.name, url: typeof c.url === 'string' ? c.url : '' };
  });
  let mainStreams = 0;
  for (let i = 0; i < 3; i++) {
    const cur = cams[i].url;
    const ans = await q.secret(`Kamera ${i + 1} – ${cams[i].name}: adres strumienia`, {
      describe: cur ? describeCameraUrl(cur) : null,
      dashClears: true,
      validate: cameraUrlCheck,
      noun: 'ukryty',
    });
    if (ans !== null) cams[i].url = ans;
    if (cams[i].url) registerConfigSecrets({ cameras: [cams[i]] });
    if (looksLikeMainStream(cams[i].url)) mainStreams++;
  }
  raw.cameras = cams.map(({ id, name, url, ...rest }) => ({ id, name, url, ...rest }));
  if (mainStreams) {
    ctx.out(`  Wskazówka: ${mainStreams} z kamer wygląda na strumień główny – podstrumień (…/102, subtype=1) mocno zmniejsza obciążenie CPU.`);
  }

  // ---- Hikvision
  section('Domofon Hikvision (furtka i dzwonek)');
  const hik = (raw.hikvision = isObj(raw.hikvision) ? raw.hikvision : {});
  hik.host = (await q.text('Adres IP domofonu (puste = bez domofonu)', hik.host || '', { validate: hostCheck })) || null;
  if (hik.host) {
    hik.username = await q.text('Użytkownik domofonu', hik.username || 'admin', { required: true });
    const pw = await q.secret('Hasło domofonu', { current: !!hik.password });
    if (pw !== null) hik.password = pw;
  }
  const door = (raw.door = isObj(raw.door) ? raw.door : {});
  if (door.type === 'http') {
    ctx.out('Furtka: zostawiam akcję HTTP z config.json (door.http).');
  } else if (door.type === 'hikconnect') {
    ctx.out('Furtka: zostawiam Hik-Connect z config.json (door.hikconnect) – sprawdzisz ją poleceniem node src/cli.js hikconnect.');
  } else if (hik.host) {
    const open = await q.yesNo('Otwierać furtkę przez domofon (przycisk „Otwórz furtkę”)?', door.type !== 'none');
    door.type = open ? 'hikvision' : 'none';
    if (open) door.doorNo = await q.int('Numer drzwi (zamka) w domofonie', Number.isInteger(door.doorNo) ? door.doorNo : 1, 1, 99);
  } else {
    door.type = 'none';
  }
  const ring = (raw.ring = isObj(raw.ring) ? raw.ring : {});
  const hadSources = Array.isArray(ring.sources);
  let sources = hadSources ? ring.sources.filter(isObj) : [{ type: 'webhook' }];
  if (hik.host) {
    const has = sources.some((s) => s.type === 'hikvision-callstatus');
    const poll = await q.yesNo('Wykrywać dzwonek, odpytując domofon co 1 s (callStatus)?', hadSources ? has : true);
    if (poll && !has) sources.unshift({ type: 'hikvision-callstatus', endpoint: 'callStatus', intervalMs: 1000 });
    if (!poll) sources = sources.filter((s) => s.type !== 'hikvision-callstatus');
  } else {
    sources = sources.filter((s) => s.type !== 'hikvision-callstatus');
  }
  if (!sources.length) sources.push({ type: 'webhook' });
  ring.sources = sources;

  // ---- gate
  section('Brama (Homebridge)');
  const gate = (raw.gate = isObj(raw.gate) ? raw.gate : {});
  const gateTypes = ['homebridge-ui', 'hap', 'none'];
  if (gate.type === 'http') gateTypes.splice(2, 0, 'http');
  gate.type = await q.choice('Sterowanie bramą', gateTypes, gateTypes.includes(gate.type) ? gate.type : 'homebridge-ui');
  if (gate.type === 'http') ctx.out('Brama: zostawiam akcje HTTP z config.json (gate.http).');
  if (gate.type === 'homebridge-ui') {
    const hb = (gate.homebridgeUi = isObj(gate.homebridgeUi) ? gate.homebridgeUi : {});
    hb.url = (await q.text('Adres Homebridge config-ui-x (np. http://IP:8581)', hb.url || '', { validate: httpUrlCheck, required: true })).replace(/\/+$/, '');
    hb.username = await q.text('Użytkownik config-ui-x', hb.username || 'admin', { required: true });
    const pw = await q.secret('Hasło config-ui-x', { current: !!hb.password });
    if (pw !== null) hb.password = pw;
    hb.accessory = await q.text('Nazwa akcesorium bramy (lista: node src/cli.js homebridge-accessories)', hb.accessory || 'Brama', { required: true });
  } else if (gate.type === 'hap') {
    const hap = (gate.hap = isObj(gate.hap) ? gate.hap : {});
    hap.host = await q.text('Adres IP Homebridge', hap.host || '', { validate: hostCheck, required: true });
    hap.port = await q.int('Port mostka HAP (np. mostka podrzędnego wtyczki bramy)', Number.isInteger(hap.port) && hap.port > 0 ? hap.port : null, 1, 65535);
    const pin = await q.secret('PIN mostka HAP (123-45-678)', { current: !!hap.pin, validate: pinCheck });
    if (pin !== null) hap.pin = pin;
    hap.accessory = await q.text('Nazwa akcesorium bramy', hap.accessory || 'Brama', { required: true });
  }
  if (gate.type === 'homebridge-ui' || gate.type === 'hap') {
    gate.mode = await q.choice('Tryb bramy (toggle/garage = GarageDoorOpener, switch = przełącznik impulsowy)', GATE_MODES, GATE_MODES.includes(gate.mode) ? gate.mode : 'toggle');
  }

  // ---- hub
  section('Hub');
  const server = (raw.server = isObj(raw.server) ? raw.server : {});
  const oldPort = Number.isInteger(server.port) && server.port > 0 ? server.port : 8090;
  server.port = await q.int('Port HTTP huba', oldPort, 1, 65535);
  let defUrl = typeof server.publicUrl === 'string' && server.publicUrl ? server.publicUrl : `http://${lanIPv4()}:${server.port}`;
  if (server.port !== oldPort) defUrl = defUrl.replace(new RegExp(`:${oldPort}(/|$)`), `:${server.port}$1`);
  ctx.out('Adres huba w sieci lokalnej, pod którym telewizor go znajdzie (ustaw w routerze stały adres IP tego komputera).');
  server.publicUrl = (await q.text('Adres huba dla telewizora (publicUrl)', defUrl, { validate: httpUrlCheck, required: true })).replace(/\/+$/, '');
  const mosaic = (raw.mosaic = isObj(raw.mosaic) ? raw.mosaic : {});
  const appleSilicon = ctx.platform === 'darwin' && ctx.arch === 'arm64';
  const defEnc = ENCODERS.includes(mosaic.encoder) ? mosaic.encoder : appleSilicon ? 'videotoolbox' : 'libx264';
  if (appleSilicon) ctx.out('Na Macu z Apple Silicon zalecany jest sprzętowy koder videotoolbox (mało pracy dla CPU).');
  mosaic.encoder = await q.choice('Koder wideo mozaiki', ENCODERS, defEnc);
  if (ctx.platform === 'darwin') {
    ctx.out('Ten Mac zasypia po około minucie bezczynności – uśpiony nie wykryje dzwonka ani nie pokaże obrazu.');
    ctx.out('Hub może temu zapobiegać (caffeinate, tylko gdy hub działa; ekran nadal może się wygaszać).');
    const host = (raw.host = isObj(raw.host) ? raw.host : {});
    host.preventIdleSleep = await q.yesNo('Nie usypiać Maca, gdy hub działa (zalecane)?', typeof host.preventIdleSleep === 'boolean' ? host.preventIdleSleep : true);
  }
  if (!isObj(raw.discovery)) raw.discovery = { mdns: true };

  // ---- tokens and the TV client
  if (tokenProblem(server.token)) {
    server.token = uniqueToken(allTokens(raw));
    registerSecret(server.token);
    ctx.out('\nWygenerowano token administratora (server.token) – nie jest wyświetlany.');
  }
  if (tvTarget.host) {
    const { created } = ensureTvClient(raw);
    if (created) ctx.out('Utworzono klienta „samsung-tv” dla aplikacji TV (uprawnienia: view, control).');
  }

  // ---- validate and write
  let problems = [];
  try {
    normalizeConfig(raw, { dir });
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    problems = err.problems;
  }
  if (problems.length) {
    ctx.out('\nKonfiguracja ma błędy:');
    for (const p of problems) ctx.out(` - ${p}`);
    const save = await q.yesNo('Zapisać mimo to (hub nie uruchomi się, dopóki ich nie poprawisz)?', false);
    if (!save) {
      ctx.out('Nie zapisano zmian.');
      return 2;
    }
  }
  writeConfigFile(ctx, file, raw, prev.hadComments);
  ctx.out(`\nZapisano ${file} (uprawnienia 600).`);
  ctx.out('Dalej:');
  ctx.out('  node src/cli.js check         – sprawdź kamery, domofon, bramę i telewizor');
  if (ctx.platform === 'darwin') ctx.out('  ../tools/mac/install.sh       – uruchom hub na stałe na tym Macu (LaunchAgent)');
  else ctx.out('  docker compose up -d          – uruchom hub (w katalogu domofon)');
  if (prev.exists) ctx.out(`Jeśli hub już działa, zrestartuj go: ${restartHint(ctx)}`);
  return problems.length ? 2 : 0;
}

// ---------------------------------------------------------------- token

async function cmdToken(ctx) {
  const prev = readRawConfig(ctx.configPath);
  const raw = prev.raw;
  raw.server = isObj(raw.server) ? raw.server : {};
  const used = allTokens(raw);
  const fresh = uniqueToken(used);
  registerSecret(fresh);
  const id = ctx.opts.client;
  if (id) {
    const c = Array.isArray(raw.clients) ? raw.clients.find((x) => isObj(x) && x.id === id) : null;
    if (!c) {
      throw new CliError(
        `W config.json nie ma klienta „${id}”. Urządzeń sparowanych nie zmienia się tym poleceniem – odwołaj je: node src/cli.js clients revoke <id>`,
        2,
      );
    }
    c.token = fresh;
  } else {
    raw.server.token = fresh;
  }
  writeConfigFile(ctx, prev.file, raw, prev.hadComments);
  if (id) ctx.out(`Wygenerowano nowy token klienta „${id}” i zapisano go w ${prev.file} (token nie jest wyświetlany).`);
  else ctx.out(`Wygenerowano nowy token administratora (server.token) i zapisano go w ${prev.file} (token nie jest wyświetlany).`);
  ctx.out(`Stary token przestanie działać po restarcie huba: ${restartHint(ctx)}`);
  const hasTvClient = Array.isArray(raw.clients) && raw.clients.some((c) => isObj(c) && c.id === TV_CLIENT.id);
  if (id === TV_CLIENT.id || (!id && !hasTvClient)) {
    ctx.out('Aplikację TV trzeba przebudować i zainstalować ponownie: ../kamery-tv/tools/tv-app.sh install tv-app run (w katalogu domofon).');
  } else if (!id) {
    ctx.out('Aplikacja TV używa własnego tokenu klienta „samsung-tv” – nie trzeba jej przebudowywać.');
  }
  return 0;
}

// ---------------------------------------------------------------- validate

/** §5.8: the "no device ring source" warning for a config (empty list when a source sees the button). */
function ringWarnings(cfg) {
  const w = ringSourceWarning(cfg.ring.sources.map((s) => s.type));
  return w ? [w] : [];
}

/** One ring source for validate: the type, for hikconnect-callstatus also the interval and the device. */
function ringSourceText(cfg, s) {
  if (s.type !== 'hikconnect-callstatus') return s.type;
  const lock = cfg.door.hikconnect && cfg.door.hikconnect.lock ? parseLockId(cfg.door.hikconnect.lock) : null;
  const dev = s.serial ? `urządzenie ${s.serial}` : lock ? `urządzenie ${lock.deviceSerial} z door.hikconnect.lock` : 'urządzenie pierwszego zamka na koncie';
  return `hikconnect-callstatus (Hik-Connect co ${s.intervalMs} ms, ${dev})`;
}

// hub 1.3.0: door.enabled / gate.enabled false with a control type set
const OFF_TEXT = 'wyłączona – przycisk ukryty na telewizorach, polecenia odrzucane';
const switchedOff = (sec) => !!sec && sec.type !== 'none' && !deviceEnabled(sec);

function placeholderWarnings(raw) {
  const text = JSON.stringify(raw);
  return PLACEHOLDER_RE.test(text) ? ['config.json zawiera wartości z przykładu (ZMIEN…) – uzupełnij je prawdziwymi danymi'] : [];
}

async function cmdValidate(ctx) {
  const { cfg, path: file, warnings } = loadConfig(ctx.configPath);
  const { raw } = readRawConfig(file);
  ctx.out(`Konfiguracja poprawna: ${file}`);
  for (const w of [...warnings, ...placeholderWarnings(raw), ...ringWarnings(cfg)]) ctx.out(`Uwaga: ${w}`);
  const camCount = cfg.cameras.filter((c) => c.url).length;
  ctx.out(`  Hub:          nasłuch ${cfg.server.bind}:${cfg.server.port}, adres dla TV ${cfg.server.publicUrl}`);
  ctx.out(`  Kamery:       ${camCount} z 3 (${cfg.cameras.map((c) => `${c.name}: ${c.url ? 'ustawiona' : 'brak'}`).join(', ')})`);
  ctx.out(`  Mozaika:      ${cfg.mosaic.encoder} ${cfg.mosaic.width}×${cfg.mosaic.height} @ ${cfg.mosaic.fps} kl/s, tryb ${cfg.mosaic.mode}`);
  const hcDoor = cfg.door.type === 'hikconnect' ? cfg.door.hikconnect : null;
  const doorExtra = cfg.door.type === 'hikvision'
    ? ` (drzwi nr ${cfg.door.doorNo})`
    : hcDoor
      ? ` (konto ${maskAccount(hcDoor.account) || '?'}, serwer ${hcDoor.apiUrl}, zamek ${hcDoor.lock || 'jedyny na koncie'})`
      : '';
  ctx.out(`  Furtka:       ${cfg.door.type}${doorExtra}${switchedOff(cfg.door) ? ` – ${OFF_TEXT} (door.enabled = false)` : ''}`);
  const acc = cfg.gate.type === 'homebridge-ui' ? cfg.gate.homebridgeUi.accessory : cfg.gate.type === 'hap' ? cfg.gate.hap.accessory : null;
  ctx.out(`  Brama:        ${cfg.gate.type}${acc ? ` (akcesorium „${acc}”, tryb ${cfg.gate.mode})` : ''}${switchedOff(cfg.gate) ? ` – ${OFF_TEXT} (gate.enabled = false)` : ''}`);
  ctx.out(`  Dzwonek:      ${cfg.ring.sources.map((s) => ringSourceText(cfg, s)).join(', ') || 'brak źródeł'}`);
  ctx.out(`  Wyświetlacze: ${cfg.displays.map((d) => `${d.name} (${d.type})`).join(', ') || 'brak'}`);
  ctx.out(`  Klienci:      admin${cfg.clients.map((c) => `, ${c.id}`).join('')}`);
  if (ctx.platform === 'darwin') ctx.out(`  Mac:          zapobieganie uśpieniu ${cfg.host.preventIdleSleep ? 'włączone' : 'WYŁĄCZONE (Mac może zasnąć i przegapić dzwonek)'}`);
  return 0;
}

// ---------------------------------------------------------------- tv-config

async function cmdTvConfig(ctx) {
  const out = ctx.opts.out;
  if (!out) throw new CliError('Podaj plik wynikowy: node src/cli.js tv-config --out <plik>', 2);
  const prev = readRawConfig(ctx.configPath);
  const raw = prev.raw;
  const { created } = ensureTvClient(raw);
  const cfg = normalizeConfig(raw, { dir: prev.dir });
  const client = cfg.clients.find((c) => c.id === TV_CLIENT.id);
  if (!client.scopes.includes('view')) throw new ConfigError([`klient „${TV_CLIENT.id}” musi mieć uprawnienie view`]);
  if (created) writeConfigFile(ctx, prev.file, raw, prev.hadComments);
  const target = path.resolve(out);
  writeFileAtomic(target, formatTvConfig(cfg.server.publicUrl, client.token), 0o600);
  ctx.out(`Zapisano konfigurację aplikacji TV: ${target} (uprawnienia 600; zawiera token klienta „${TV_CLIENT.id}”).`);
  ctx.out(`  Adres huba dla telewizora: ${cfg.server.publicUrl}`);
  if (!client.scopes.includes('control') && !client.scopes.includes('admin')) {
    ctx.out(`Uwaga: klient „${TV_CLIENT.id}” nie ma uprawnienia control – przyciski furtki i bramy na TV nie zadziałają.`);
  }
  const rawServer = isObj(raw.server) ? raw.server : {};
  if (!rawServer.publicUrl) {
    ctx.out('Uwaga: server.publicUrl nie jest ustawiony – użyto adresu wykrytego automatycznie. Ustaw stały adres (node src/cli.js setup).');
  }
  try {
    const h = new URL(cfg.server.publicUrl).hostname;
    if (h === 'localhost' || h.startsWith('127.') || h === '[::1]') {
      ctx.out('Uwaga: publicUrl wskazuje na ten komputer (127.0.0.1) – telewizor się z nim nie połączy. Ustaw adres IP huba w sieci lokalnej.');
    }
  } catch { /* validated by normalizeConfig */ }
  if (created) {
    ctx.out(`Utworzono klienta „${TV_CLIENT.id}” (uprawnienia: ${TV_CLIENT.scopes.join(', ')}) w ${prev.file}.`);
    const base = Number.isInteger(cfg.server.port) && cfg.server.port > 0 ? hubBaseUrl(cfg.server) : null;
    const up = base ? await hubIsUp(base) : null;
    ctx.out(`${up ? 'Hub działa – ' : ''}zrestartuj hub, aby wczytał nowego klienta (inaczej TV dostanie odmowę dostępu): ${restartHint(ctx)}`);
  }
  return 0;
}

// ---------------------------------------------------------------- check

function probeCamera(cam, ffprobe, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(ffprobe, ffprobeArgs(cam), { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    } catch (err) {
      resolve({ ok: false, error: `nie można uruchomić ffprobe (${err.code || err.message})` });
      return;
    }
    trackChild(proc);
    let out = '';
    let errText = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch { /* gone */ }
      finish({ ok: false, error: `brak odpowiedzi w ${Math.round(timeoutMs / 1000)} s` });
    }, timeoutMs);
    proc.stdout.on('data', (c) => {
      if (out.length < 1024 * 1024) out += c;
    });
    proc.stderr.on('data', (c) => {
      errText = (errText + c).slice(-4000);
    });
    proc.on('error', (err) => {
      finish({
        ok: false,
        error: err.code === 'ENOENT' ? `nie znaleziono programu ${ffprobe} (zainstaluj ffmpeg, np. brew install ffmpeg)` : `ffprobe: ${err.code || err.message}`,
      });
    });
    proc.on('close', (code) => {
      const j = parseJsonSafe(out);
      const s = j && Array.isArray(j.streams) ? j.streams.find((x) => x && x.codec_type === 'video') || j.streams[0] : null;
      if (code === 0 && s) {
        const rate = (r) => {
          const m = /^(\d+)\/(\d+)$/.exec(String(r || ''));
          return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : null;
        };
        const fps = rate(s.avg_frame_rate) || rate(s.r_frame_rate);
        finish({ ok: true, codec: s.codec_name || '?', width: s.width, height: s.height, fps: fps ? Math.round(fps * 100) / 100 : null });
        return;
      }
      // the last stderr line, with every URL removed (it may carry the camera password)
      const last = errText.trim().split('\n').filter(Boolean).pop() || `kod wyjścia ${code}`;
      const clean = last.split(cam.url).join('<adres kamery>').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<adres kamery>');
      finish({ ok: false, error: clean.slice(0, 300) });
    });
  });
}

async function cmdCheck(ctx) {
  const { cfg, path: file, dir, warnings } = loadConfig(ctx.configPath);
  const { raw } = readRawConfig(file);
  let problems = 0;
  const good = (m) => ctx.out(`  ✓ ${m}`);
  const bad = (m) => {
    problems++;
    ctx.out(`  ✗ ${m}`);
  };
  const info = (m) => ctx.out(`  – ${m}`);
  const errMsg = (err) => redact((err && err.message) || String(err));

  ctx.out(`Sprawdzam ${file} – nic nie jest zmieniane, furtka i brama nie są poruszane.`);
  for (const w of [...warnings, ...placeholderWarnings(raw), ...ringWarnings(cfg)]) ctx.out(`Uwaga: ${w}`);

  // ---- cameras
  ctx.out('\nKamery:');
  const ffprobe = ffprobePathFor(cfg.mosaic);
  const results = await Promise.all(cfg.cameras.map((cam) => (cam.url ? probeCamera(cam, ffprobe) : Promise.resolve(null))));
  cfg.cameras.forEach((cam, i) => {
    const label = `${i + 1}. ${cam.name}`;
    const r = results[i];
    if (!r) return info(`${label}: nie skonfigurowano (kafelek będzie pusty)`);
    if (!r.ok) return bad(`${label}: ${r.error}`);
    good(`${label}: ${r.codec} ${r.width}×${r.height}${r.fps ? `, ${r.fps} kl/s` : ''}`);
    if (r.width > 1280 || looksLikeMainStream(cam.url)) {
      info('   to strumień o dużej rozdzielczości – podstrumień (Hikvision …/Channels/102, Imou subtype=1) odciąży CPU');
    }
  });

  // ---- Hikvision
  ctx.out('\nDomofon Hikvision:');
  const ringSrc = cfg.ring.sources.find((s) => s.type === 'hikvision-callstatus');
  if (!cfg.hikvision.host) {
    info('nie skonfigurowano (hikvision.host)');
  } else {
    const hik = new Hikvision(cfg.hikvision, { log: silentLog });
    let stop = false;
    const fail = (what, err) => {
      if (AUTH_CODES.has(err && err.code)) {
        bad(`${HIK_AUTH_FAILED_MSG} – dalsze zapytania pominięte, żeby nie zablokować konta`);
        stop = true;
      } else if (err && (err.code === 'NET' || err.code === 'TIMEOUT')) {
        bad(`${what}: ${errMsg(err)}`);
        stop = true;
      } else {
        bad(`${what}: ${errMsg(err)}`);
      }
    };
    try {
      const d = await hik.deviceInfo();
      good(`${cfg.hikvision.host}: model ${d.model || '?'}, firmware ${d.firmwareVersion || '?'}${d.firmwareReleasedDate ? ` (${d.firmwareReleasedDate})` : ''}`);
    } catch (err) {
      fail('informacje o urządzeniu', err);
    }
    if (!stop) {
      const ep = ringSrc ? ringSrc.endpoint : 'callStatus';
      try {
        const st = await hik.callStatus(ep);
        good(`stan połączenia (${ep}): ${st}${CALL_STATE_PL[st] ? ` – ${CALL_STATE_PL[st]}` : ''}`);
      } catch (err) {
        fail(`stan połączenia (${ep})`, err);
      }
    }
    if (!stop && switchedOff(cfg.door) && cfg.door.type === 'hikvision') {
      info(`furtka ${OFF_TEXT} (door.enabled = false) – możliwości drzwi nie są sprawdzane`);
    } else if (!stop && cfg.door.type === 'hikvision') {
      try {
        const c = await hik.doorCapabilities();
        const range = c.doorMin !== null && c.doorMax !== null ? `${c.doorMin}–${c.doorMax}` : '?';
        good(`drzwi: numery ${range}, polecenia: ${c.cmds.join(', ') || '?'} (skonfigurowano nr ${cfg.door.doorNo})`);
        if (c.doorMax !== null && (cfg.door.doorNo < (c.doorMin ?? 1) || cfg.door.doorNo > c.doorMax)) {
          bad(`door.doorNo = ${cfg.door.doorNo} jest poza zakresem obsługiwanym przez domofon (${range})`);
        }
      } catch (err) {
        if (AUTH_CODES.has(err && err.code)) fail('możliwości drzwi', err);
        else info(`nie udało się odczytać możliwości drzwi (${errMsg(err)}) – to nie musi być błąd`);
      }
    }
    if (!ringSrc && cfg.door.type !== 'hikvision') info('domofon nie jest używany ani do furtki, ani do dzwonka');
  }

  // ---- Hik-Connect door (cloud): a login attempt is left to `hikconnect`
  const hcRing = cfg.ring.sources.find((s) => s.type === 'hikconnect-callstatus');
  if (cfg.door.type === 'hikconnect' || hcRing) {
    ctx.out(`\n${cfg.door.type === 'hikconnect' ? 'Furtka' : 'Dzwonek'} (Hik-Connect):`);
    // the account keeps serving the doorbell only when a hikconnect-callstatus ring source uses it
    if (cfg.door.type === 'hikconnect' && switchedOff(cfg.door)) info(`furtka ${OFF_TEXT} (door.enabled = false)${hcRing ? '; konto służy dalej dzwonkowi' : ''}`);
    info('logowanie do chmury Hik-Connect nie jest tu sprawdzane – użyj: node src/cli.js hikconnect');
    if (hcRing) info(`dzwonek: ${ringSourceText(cfg, hcRing)} – stan pokazuje node src/cli.js status`);
  }

  // ---- gate
  ctx.out('\nBrama:');
  if (cfg.gate.type === 'none') {
    info('nie skonfigurowano (gate.type = none)');
  } else if (switchedOff(cfg.gate)) {
    info(`${OFF_TEXT} (gate.enabled = false) – połączenie (${cfg.gate.type}) nie jest sprawdzane`);
  } else if (cfg.gate.type === 'http') {
    info('akcje HTTP nie są sprawdzane, żeby nie poruszyć bramy; stan bramy jest nieznany');
  } else {
    const gate = createGate(cfg, { log: silentLog });
    const via = cfg.gate.type === 'homebridge-ui' ? `Homebridge config-ui-x ${cfg.gate.homebridgeUi.url}` : `mostek HAP ${cfg.gate.hap.host}:${cfg.gate.hap.port}`;
    if (cfg.gate.mode === 'switch') {
      try {
        const names = await gate.describe();
        const want = String(gate.state().accessory || '').toLowerCase();
        if (names.some((n) => String(n).toLowerCase() === want)) good(`${via}: akcesorium „${gate.state().accessory}” znalezione (tryb switch, stan nieznany)`);
        else bad(`${via}: nie znaleziono akcesorium „${gate.state().accessory}”. Dostępne: ${names.join(', ') || '(brak)'}`);
      } catch (err) {
        bad(`${via}: ${errMsg(err)}`);
      }
    } else {
      const st = await gate.getState();
      const s = gate.state();
      if (s.resolved) good(`${via}: akcesorium „${s.accessory}” znalezione, stan: ${GATE_STATE_PL[st] || st}`);
      else bad(`${via}: ${redact(s.error || 'nie znaleziono akcesorium')}`);
    }
  }

  // ---- displays
  ctx.out('\nTelewizor i inne wyświetlacze:');
  if (!cfg.displays.length) info('nie skonfigurowano (tv.host) – po dzwonku nic nie zostanie uruchomione');
  for (const d of cfg.displays) {
    if (d.type === 'samsung-tizen') {
      const tv = new SamsungTv({ ...d }, { log: silentLog });
      const on = await tv.isOn();
      if (on) good(`${d.name} (${d.host}): włączony`);
      else info(`${d.name} (${d.host}): wyłączony lub nieosiągalny – aplikacja uruchomi się po dzwonku tylko na włączonym TV`);
      let st = null;
      try {
        const port = Number(d.restPort) || 8001;
        const h = String(d.host).includes(':') && !String(d.host).startsWith('[') ? `[${d.host}]` : d.host;
        const r = await httpRequest({ method: 'GET', url: `http://${h}:${port}/api/v2/applications/${encodeURIComponent(d.appId)}`, timeoutMs: 3000 });
        st = r.status;
      } catch {
        st = null;
      }
      if (st === 200) good(`aplikacja ${d.appId} jest zainstalowana`);
      else if (st === 404) bad(`aplikacja ${d.appId} nie jest zainstalowana na TV – zainstaluj ją (README, rozdział „Aplikacja na telewizor”)`);
      else if (on) bad(`nie udało się sprawdzić aplikacji ${d.appId}${st ? ` (HTTP ${st})` : ''}`);
      else info('instalacja aplikacji nie została sprawdzona (TV nie odpowiada)');
    } else if (d.type === 'android-adb') {
      const disp = createDisplay(d, { log: silentLog, configDir: dir });
      const on = disp ? await disp.isOn() : false;
      const s = disp ? disp.state() : {};
      if (on) good(`${d.name} (${d.host}:${d.port}, adb): włączony`);
      else if (s.code === 'ADB_UNAUTHORIZED' || s.code === 'ADB_MISSING') bad(`${d.name}: ${redact(s.error || s.code)}`);
      else info(`${d.name} (${d.host}:${d.port}, adb): wyłączony lub brak połączenia${s.error ? ` (${redact(s.error)})` : ''}`);
    } else {
      info(`${d.name} (webhook): wywoływany tylko przy dzwonku – nie jest sprawdzany`);
    }
  }

  // ---- hub
  ctx.out('\nHub:');
  const port = cfg.server.port;
  if (port > 0) {
    const base = hubBaseUrl(cfg.server);
    const up = await hubIsUp(base);
    if (up) good(`działa (wersja ${up.version || '?'}) pod ${base}`);
    else info(`nie działa pod ${base} (to nie błąd, jeśli jeszcze go nie uruchomiono)`);
  } else {
    info('server.port = 0 – sprawdzanie działającego huba pominięte');
  }

  ctx.out('');
  if (problems) ctx.out(`Wynik: problemów: ${problems} – szczegóły powyżej (✗).`);
  else ctx.out('Wynik: wszystko w porządku.');
  return problems ? 1 : 0;
}

// ---------------------------------------------------------------- watch-ring

async function cmdWatchRing(ctx) {
  const { cfg } = loadConfig(ctx.configPath);
  if (!cfg.hikvision.host) throw new CliError('Brak hikvision.host w konfiguracji – watch-ring odpytuje domofon Hikvision.', 2);
  const src = cfg.ring.sources.find((s) => s.type === 'hikvision-callstatus');
  const endpoint = ctx.opts.endpoint || (src ? src.endpoint : 'callStatus');
  if (!['callStatus', 'callerInfo'].includes(endpoint)) throw new CliError('--endpoint: dozwolone callStatus albo callerInfo', 2);
  const interval = ctx.opts.interval === undefined ? 1000 : Number(ctx.opts.interval);
  if (!Number.isInteger(interval) || interval < 100 || interval > 60000) throw new CliError('--interval: podaj liczbę milisekund 100–60000', 2);
  const hik = new Hikvision(cfg.hikvision, { log: silentLog });
  const ac = new AbortController();
  const onSig = () => ac.abort();
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);
  ctx.out(`Nasłuchuję domofonu ${cfg.hikvision.host} (${endpoint}, co ${interval} ms). Naciśnij przycisk na panelu przy furtce.`);
  ctx.out('Ctrl+C kończy.');
  let last = null;
  let lastErr = null;
  let changes = 0;
  let rings = 0;
  let code = 0;
  let backoff = 0;
  try {
    while (!ac.signal.aborted) {
      try {
        const st = await hik.callStatus(endpoint);
        backoff = 0;
        if (lastErr) {
          ctx.out(`${fmtTime()}  połączenie z domofonem przywrócone`);
          lastErr = null;
        }
        if (st !== last) {
          if (last !== null) changes++;
          if (st === 'ring') rings++;
          ctx.out(`${fmtTime()}  ${st}${CALL_STATE_PL[st] ? ` (${CALL_STATE_PL[st]})` : ''}${st === 'ring' ? '  ← DZWONEK' : ''}`);
          last = st;
        }
      } catch (err) {
        if (AUTH_CODES.has(err && err.code)) {
          ctx.out(`${fmtTime()}  ${HIK_AUTH_FAILED_MSG}`);
          ctx.out('Przerwano odpytywanie, żeby nie zablokować konta domofonu.');
          code = 1;
          break;
        }
        const m = redact(err && err.message ? err.message : String(err));
        if (m !== lastErr) ctx.out(`${fmtTime()}  błąd: ${m}`);
        lastErr = m;
        backoff = Math.min(backoff ? backoff * 2 : 1000, 10000);
      }
      await sleep(interval + backoff, ac.signal);
    }
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
  }
  ctx.out(`Zakończono. Zmian stanu: ${changes}, dzwonków: ${rings}.`);
  return code;
}

// ---------------------------------------------------------------- Homebridge

async function cmdHomebridgeAccessories(ctx) {
  const prev = readRawConfig(ctx.configPath, { mustExist: false });
  const raw = prev.raw || {};
  const g = isObj(raw.gate) ? raw.gate : {};
  const hb = isObj(g.homebridgeUi) ? g.homebridgeUi : {};
  const q = questions(ctx);
  const url = (ctx.opts.url || hb.url || (await q.text('Adres Homebridge config-ui-x (np. http://IP:8581)', '', { validate: httpUrlCheck, required: true }))).replace(/\/+$/, '');
  if (!url || httpUrlCheck(url)) throw new CliError('Podaj adres config-ui-x (http://host:8581) – w config.json (gate.homebridgeUi.url) albo opcją --url', 2);
  const username = ctx.opts.user || hb.username || (await q.text('Użytkownik config-ui-x', 'admin', { required: true }));
  let password = typeof hb.password === 'string' && hb.password && !ctx.opts.user ? hb.password : null;
  if (!password) password = await q.secret('Hasło config-ui-x');
  if (!password) throw new CliError('Nie podano hasła config-ui-x.', 2);
  registerSecret(password);
  let otp = hb.otp ? String(hb.otp) : null;
  const make = () => new HomebridgeUiGate({ url, username, password, otp, accessory: hb.accessory || 'Brama', mode: g.mode || 'toggle' }, { log: silentLog });
  let list;
  try {
    list = await make().listAccessories();
  } catch (err) {
    if (err && err.code === 'AUTH' && err.status === 412 && !otp) {
      otp = await q.text('Kod 2FA (OTP) config-ui-x', '', { required: true });
      list = await make().listAccessories();
    } else {
      throw new CliError(`Homebridge (${url}): ${redact(err && err.message ? err.message : String(err))}`, 1);
    }
  }
  const want = String(hb.accessory || '').toLowerCase();
  const typeOf = (a) => a.humanType || a.type || '?';
  const rows = list.map((a) => [
    a.name || '?',
    typeOf(a),
    a.state ? GATE_STATE_PL[a.state] || (a.state === 'on' ? 'włączony' : a.state === 'off' ? 'wyłączony' : a.state) : '-',
    want && String(a.name || '').toLowerCase() === want ? '← gate.homebridgeUi.accessory' : '',
  ]);
  ctx.out(`Akcesoria w Homebridge (${url}): ${list.length}`);
  for (const line of table(rows, ['Nazwa', 'Typ', 'Stan', ''])) ctx.out(line);
  ctx.out('');
  ctx.out('Do bramy nadaje się usługa Garage Door Opener (tryb toggle albo garage) lub Switch (tryb switch).');
  ctx.out('Wpisz jej nazwę w config.json: gate.homebridgeUi.accessory (albo podaj ją w node src/cli.js setup).');
  if (want && !list.some((a) => String(a.name || '').toLowerCase() === want)) {
    ctx.out(`Uwaga: skonfigurowanego akcesorium „${hb.accessory}” nie ma na liście.`);
  }
  return 0;
}

async function hbLogin(url, username, password, otp) {
  const body = { username, password };
  if (otp) body.otp = otp;
  let r;
  try {
    r = await httpRequest({
      method: 'POST',
      url: `${url}/api/auth/login`,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: 8000,
    });
  } catch (err) {
    throw new CliError(`Homebridge (${url}) nie odpowiada: ${redact(err.message)}`, 1);
  }
  const j = parseJsonSafe(r.body);
  if (r.status >= 200 && r.status < 300 && j && j.access_token) {
    registerSecret(j.access_token);
    return String(j.access_token);
  }
  if (r.status === 412) return { needOtp: true };
  if (r.status === 401 || r.status === 403) throw new CliError('Homebridge: błędny login, hasło lub kod 2FA.', 1);
  throw new CliError(`Homebridge: logowanie nieudane (HTTP ${r.status}).`, 1);
}

async function cmdImportCameras(ctx) {
  const prev = readRawConfig(ctx.configPath);
  const raw = prev.raw;
  const g = isObj(raw.gate) ? raw.gate : {};
  const hb = isObj(g.homebridgeUi) ? g.homebridgeUi : {};
  const q = questions(ctx);
  ctx.out('Import adresów kamer z wtyczki Camera-ffmpeg w Homebridge.');
  ctx.out('Login administratora config-ui-x jest używany tylko teraz i nie zostanie zapisany.');
  const url = (ctx.opts.url || (await q.text('Adres Homebridge config-ui-x', hb.url || '', { validate: httpUrlCheck, required: true }))).replace(/\/+$/, '');
  if (!url || httpUrlCheck(url)) throw new CliError('Podaj adres config-ui-x (http://host:8581).', 2);
  const username = await q.text('Użytkownik administratora config-ui-x', ctx.opts.user || hb.username || 'admin', { required: true });
  const password = await q.secret('Hasło administratora config-ui-x');
  if (!password) throw new CliError('Nie podano hasła – przerwano.', 2);
  let token = await hbLogin(url, username, password, null);
  if (isObj(token) && token.needOtp) {
    const otp = await q.text('Kod 2FA (OTP)', '', { required: true });
    token = await hbLogin(url, username, password, otp);
    if (isObj(token)) throw new CliError('Homebridge: wymagany poprawny kod 2FA.', 1);
  }
  let r;
  try {
    r = await httpRequest({ method: 'GET', url: `${url}/api/config-editor`, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, timeoutMs: 8000 });
  } catch (err) {
    throw new CliError(`Homebridge nie odpowiada: ${redact(err.message)}`, 1);
  }
  if (r.status === 401 || r.status === 403) throw new CliError('Homebridge odmówił odczytu konfiguracji – potrzebne jest konto administratora.', 1);
  const hbConfig = parseJsonSafe(r.body);
  if (r.status !== 200 || !isObj(hbConfig)) throw new CliError(`Homebridge: nie udało się odczytać konfiguracji (HTTP ${r.status}).`, 1);
  const found = [];
  for (const p of Array.isArray(hbConfig.platforms) ? hbConfig.platforms : []) {
    if (!isObj(p) || !/^camera-?ffmpeg$/i.test(String(p.platform || ''))) continue;
    for (const cam of Array.isArray(p.cameras) ? p.cameras : []) {
      const src = isObj(cam) && isObj(cam.videoConfig) ? cam.videoConfig.source : null;
      const parsed = extractInputUrl(src);
      if (parsed) {
        registerConfigSecrets({ cameras: [{ url: parsed.url }] });
        registerSecret(parsed.url);
      }
      found.push({ name: String((isObj(cam) && cam.name) || `kamera ${found.length + 1}`), input: parsed });
    }
  }
  if (!found.length) throw new CliError('W Homebridge nie znaleziono kamer wtyczki Camera-ffmpeg.', 1);
  ctx.out(`\nKamery w Homebridge (Camera-ffmpeg): ${found.length}`);
  found.forEach((c, i) => ctx.out(`  ${i + 1}. ${c.name}${c.input ? '' : ' (brak adresu po -i – nie da się użyć)'}`));
  const oldCams = Array.isArray(raw.cameras) ? raw.cameras : [];
  const cams = DEFAULT_CAMERAS.map((def, i) => {
    const c = isObj(oldCams[i]) ? oldCams[i] : {};
    return { ...c, id: c.id || def.id, name: c.name || def.name, url: typeof c.url === 'string' ? c.url : '' };
  });
  const assigned = [];
  for (let i = 0; i < 3; i++) {
    const n = await q.int(`Numer kamery dla „${cams[i].name}” (0 = brak, Enter = bez zmian)`, null, 0, found.length, { allowEmpty: true });
    if (n === null) continue;
    if (n === 0) {
      cams[i].url = '';
      assigned.push(`${cams[i].name} ← brak`);
      continue;
    }
    const f = found[n - 1];
    if (!f.input) {
      ctx.out(`  Kamera „${f.name}” nie ma adresu po -i – pomijam.`);
      continue;
    }
    cams[i].url = f.input.url;
    if (f.input.transport) cams[i].transport = f.input.transport;
    assigned.push(`${cams[i].name} ← „${f.name}”`);
  }
  if (!assigned.length) {
    ctx.out('Nic nie zmieniono.');
    return 0;
  }
  raw.cameras = cams.map(({ id, name, url, ...rest }) => ({ id, name, url, ...rest }));
  writeConfigFile(ctx, prev.file, raw, prev.hadComments);
  ctx.out(`Zapisano w ${prev.file}: ${assigned.join(', ')} (adresy nie są wyświetlane).`);
  if (raw.cameras.some((c) => looksLikeMainStream(c.url))) {
    ctx.out('Wskazówka: część adresów wskazuje strumień główny – podstrumień (…/Channels/102, subtype=1) odciąży CPU.');
  }
  ctx.out(`Sprawdź kamery: node src/cli.js check. Jeśli hub działa, zrestartuj go: ${restartHint(ctx)}`);
  return 0;
}

// ---------------------------------------------------------------- hub commands

async function cmdHealthz(ctx) {
  const access = { ...hubAccessLenient(ctx) };
  const waitSec = ctx.opts.wait === undefined ? 0 : Number(ctx.opts.wait);
  if (!Number.isFinite(waitSec) || waitSec < 0 || waitSec > 300) throw new CliError('--wait: podaj liczbę sekund 0–300', 2);
  const deadline = Date.now() + waitSec * 1000;
  for (;;) {
    const up = await hubIsUp(access.base);
    if (up) {
      ctx.out(`Hub działa (wersja ${up.version || '?'}) pod ${access.base}`);
      return 0;
    }
    if (Date.now() >= deadline) break;
    await sleep(500);
  }
  ctx.out(`Hub nie odpowiada pod ${access.base}`);
  return 1;
}

/** Base URL without requiring a token (healthz). */
function hubAccessLenient(ctx) {
  if (ctx.opts.hub) {
    if (!/^https?:\/\/[^\s/?#]+/i.test(ctx.opts.hub)) throw new CliError('Opcja --hub wymaga adresu http://host:port', 2);
    return { base: ctx.opts.hub.replace(/\/+$/, ''), token: null };
  }
  const { raw } = readRawConfig(ctx.configPath);
  const server = isObj(raw.server) ? raw.server : {};
  const port = server.port === undefined || server.port === null ? 8090 : Number(server.port);
  if (!Number.isInteger(port) || port < 1) throw new CliError('server.port = 0 – podaj adres huba: --hub http://127.0.0.1:<port>', 2);
  return { base: hubBaseUrl({ port, bind: server.bind }), token: null };
}

async function cmdStatus(ctx) {
  const access = hubAccess(ctx);
  const h = await hubIsUp(access.base);
  if (!h) {
    ctx.out(`Hub nie odpowiada pod ${access.base}.`);
    ctx.out(ctx.platform === 'darwin' ? 'Mac: tools/mac/status.sh pokaże stan usługi i ostatnie logi.' : 'Docker: docker compose ps · docker compose logs --tail 50');
    return 1;
  }
  const { status, json: s } = await hubCall(ctx, access, 'GET', '/api/state');
  if (status !== 200) throw new CliError(`Hub zwrócił HTTP ${status}`, 1);
  const now = Number.isFinite(s.now) ? s.now : Date.now();
  ctx.out(`Hub: działa, wersja ${s.version || h.version || '?'}, od ${fmtDateTime(s.startedAt)} (${access.base})`);
  const m = s.mosaic || {};
  ctx.out(`Mozaika: ${m.running ? `działa (${m.encoder || '?'} ${m.width}×${m.height} @ ${m.fps} kl/s, klienci live.ts: ${m.tsClients ?? 0})` : `zatrzymana (tryb ${m.mode || '?'})`}${m.error ? ` – błąd: ${m.error}` : ''}`);
  for (const c of s.cameras || []) ctx.out(`  kamera ${c.name}: ${CAMERA_STATE_PL[c.state] || c.state}${c.error ? ` (${c.error})` : ''}`);
  const r = s.ring || {};
  ctx.out(`Dzwonek: ${Number.isFinite(r.lastRingAt) ? `ostatni ${fmtDateTime(r.lastRingAt)} (${fmtAgo(now - r.lastRingAt)} temu${r.lastSource ? `, ${r.lastSource}` : ''})` : 'jeszcze nie dzwonił'}; przerwa po dzwonku ${r.cooldownSec ?? '?'} s`);
  if (r.warning) ctx.out(`  UWAGA: ${r.warning}`);
  for (const src of r.sources || []) {
    const st = src.lastStatus && CALL_STATE_PL[src.lastStatus] ? ` (stan: ${src.lastStatus})` : '';
    ctx.out(`  źródło ${src.type}: ${src.state}${st}${src.error ? ` – ${src.error}` : ''}`);
  }
  const res = (x) => (x ? `${x.ok ? 'OK' : `błąd: ${x.error || x.code || '?'}`} ${fmtDateTime(x.at)}` : 'brak');
  // hub 1.3.0: a door/gate with a control type but door.enabled / gate.enabled false reads „wyłączona”
  const what = (d) => (d.type !== 'none' && d.enabled === false ? `${OFF_TEXT} (typ ${d.type})` : d.type);
  if (s.door) {
    const hc = s.door.hikconnect ? ` (Hik-Connect: ${HC_STATUS_PL[s.door.hikconnect.status] || s.door.hikconnect.status}${s.door.hikconnect.lockName ? `, zamek „${s.door.hikconnect.lockName}”` : ''})` : '';
    ctx.out(`Furtka: ${what(s.door)}${hc}${s.door.type !== 'none' ? `, ostatnio: ${res(s.door.lastResult)}` : ''}${s.door.error ? ` – ${s.door.error}` : ''}`);
  }
  if (s.gate) ctx.out(`Brama: ${what(s.gate)}${s.gate.type !== 'none' ? `, stan: ${GATE_STATE_PL[s.gate.state] || s.gate.state}, ostatnio: ${res(s.gate.lastResult)}` : ''}${s.gate.error ? ` – ${s.gate.error}` : ''}`);
  for (const d of s.displays || []) {
    const l = d.lastLaunch;
    ctx.out(`Wyświetlacz ${d.name} (${d.type}): osiągalny: ${d.reachable === true ? 'tak' : d.reachable === false ? 'nie' : '?'}, ostatnie uruchomienie: ${l ? `${l.ok ? `OK (${l.method || '?'})` : `nieudane – ${l.error || l.code || '?'}`} ${fmtDateTime(l.at)}` : 'brak'}`);
  }
  if (s.host) {
    const p = s.host.preventIdleSleep || {};
    const md = s.host.mdns || {};
    ctx.out(`Komputer: zapobieganie uśpieniu: ${p.enabled ? p.state || '?' : 'wyłączone'}; mDNS: ${md.enabled === false ? 'wyłączone' : md.state || '?'}`);
    const pa = s.host.portalAttach;
    if (pa) {
      if (!pa.enabled) ctx.out('Portal Usług (portal-attach): wyłączony');
      else {
        const extra = [
          pa.container ? `kontener ${pa.container}` : null,
          `sieć ${pa.network || '?'}`,
          `podłączeń: ${pa.attachCount ?? 0}${Number.isFinite(pa.lastAttachAt) ? `, ostatnie ${fmtDateTime(pa.lastAttachAt)}` : ''}`,
        ].filter(Boolean);
        ctx.out(`Portal Usług (portal-attach): ${ATTACH_STATE_PL[pa.state] || pa.state || '?'} (${extra.join(', ')})${pa.error ? ` – ${pa.error}` : ''}`);
      }
    }
  }
  if (s.process) {
    const pr = s.process;
    ctx.out(
      `Proces huba: pid ${pr.pid ?? '?'}, działa ${fmtAgo(Number(pr.uptimeSec) * 1000)}, pamięć ${pr.rssMB ?? '?'} MB (sterta ${pr.heapMB ?? '?'} MB), CPU ${pr.cpuPercent ?? '?'}%, Node ${pr.node || '?'} (${pr.platform || '?'})`,
    );
    ctx.out(`Konfiguracja huba: rewizja ${pr.configRevision || '?'}${pr.configSource ? `, źródło: ${pr.configSource}` : ''}${pr.configPath ? ` (${pr.configPath})` : ''}`);
  }
  if (s.pairing && Array.isArray(s.pairing.pending)) {
    ctx.out(`Prośby o sparowanie: ${s.pairing.pending.length}${s.pairing.pending.length ? ' (node src/cli.js pair list)' : ''}`);
  }
  return 0;
}

async function cmdRing(ctx) {
  const access = hubAccess(ctx);
  const { status, json } = await hubCall(ctx, access, 'POST', '/api/ring', {});
  if (status === 200 && json.accepted) {
    ctx.out('Dzwonek przyjęty – hub uruchamia mozaikę i aplikację na telewizorze (jeśli TV jest włączony).');
    return 0;
  }
  if (status === 200) {
    ctx.out('Dzwonek zignorowany – trwa przerwa po poprzednim dzwonku (ring.cooldownSec). Spróbuj za chwilę.');
    return 0;
  }
  if (status === 404) throw new CliError('Źródło dzwonka „webhook” nie jest włączone (ring.sources) – dodaj {"type":"webhook"} i zrestartuj hub.', 1);
  throw new CliError(`Hub zwrócił HTTP ${status}${json.error ? ` (${json.error})` : ''}`, 1);
}

export function parseScopes(text) {
  if (text === undefined || text === null) return ['view', 'control'];
  const list = String(text).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length || !list.every((s) => SCOPES.includes(s))) {
    throw new CliError(`Nieprawidłowe uprawnienia (--scopes) – dozwolone: ${SCOPES.join(', ')}, rozdzielone przecinkami`, 2);
  }
  return SCOPES.filter((s) => list.includes(s));
}

async function cmdPair(ctx) {
  const sub = ctx.args[0] || 'list';
  if (sub === 'list') {
    const access = hubAccess(ctx);
    const { status, json } = await hubCall(ctx, access, 'GET', '/api/state');
    if (status !== 200) throw new CliError(`Hub zwrócił HTTP ${status}`, 1);
    const pending = json.pairing && Array.isArray(json.pairing.pending) ? json.pairing.pending : [];
    if (!pending.length) {
      ctx.out('Brak próśb o sparowanie. Na nowym urządzeniu wybierz parowanie – pokaże ono 6-cyfrowy kod.');
      return 0;
    }
    const now = Number.isFinite(json.now) ? json.now : Date.now();
    ctx.out(`Prośby o sparowanie (${pending.length}):`);
    // the requestId is the bearer of the issued token: never printed
    const rows = pending.map((p) => [
      p.code,
      `„${p.name}”`,
      p.kind,
      cleanIp(p.ip),
      `${fmtAgo(Number.isFinite(p.ageMs) ? p.ageMs : now - p.createdAt)} temu`,
      Number.isFinite(p.expiresAt) ? `za ${fmtAgo(p.expiresAt - now)}` : '?',
    ]);
    for (const line of table(rows, ['Kod', 'Nazwa', 'Rodzaj', 'Adres IP', 'Zgłoszona', 'Wygasa'])) ctx.out(line);
    ctx.out('Zatwierdź: node src/cli.js pair approve <kod> [--scopes view,control] · odrzuć: node src/cli.js pair reject <kod>');
    return 0;
  }
  if (sub === 'approve' || sub === 'reject') {
    const code = ctx.args[1];
    if (!code || !PAIR_CODE_RE.test(code)) throw new CliError(`Podaj 6-cyfrowy kod z ekranu urządzenia: node src/cli.js pair ${sub} <kod>`, 2);
    const scopes = sub === 'approve' ? parseScopes(ctx.opts.scopes) : null;
    const access = hubAccess(ctx);
    const { status, json } = await hubCall(ctx, access, 'POST', `/api/pair/${sub}`, sub === 'approve' ? { code, scopes } : { code });
    if (status === 200) {
      if (sub === 'approve') {
        ctx.out(`Zatwierdzono urządzenie „${json.name}” (${json.kind}) jako klienta ${json.clientId}, uprawnienia: ${(json.scopes || scopes).join(', ')}.`);
        ctx.out('Urządzenie samo odbierze swój token w ciągu kilku sekund (najpóźniej w 5 min).');
        if ((json.scopes || scopes).includes('admin')) ctx.out('Uwaga: uprawnienie admin daje pełny dostęp do huba.');
      } else {
        ctx.out(`Odrzucono prośbę o sparowanie z kodem ${code}.`);
      }
      return 0;
    }
    if (status === 404) throw new CliError(`Nie ma prośby o sparowanie z kodem ${code} – kod mógł wygasnąć (ważny 5 min). Lista: node src/cli.js pair list`, 1);
    if (status === 409) throw new CliError(`Prośba z kodem ${code} nie czeka już na zatwierdzenie (stan: ${PAIR_STATE_PL[json.state] || json.state || '?'}).`, 1);
    if (status === 400 && json.error === 'bad-scopes') throw new CliError(`Hub odrzucił uprawnienia – dozwolone: ${SCOPES.join(', ')}`, 2);
    if (status === 500) throw new CliError('Hub nie mógł zapisać pliku klientów (config/state/clients.json) – sprawdź uprawnienia katalogu.', 1);
    throw new CliError(`Hub zwrócił HTTP ${status}${json.error ? ` (${json.error})` : ''}`, 1);
  }
  throw new CliError('Użycie: node src/cli.js pair list | pair approve <kod> [--scopes view,control] | pair reject <kod>', 2);
}

async function cmdClients(ctx) {
  const sub = ctx.args[0] || 'list';
  if (sub === 'list') {
    const access = hubAccess(ctx);
    const { status, json } = await hubCall(ctx, access, 'GET', '/api/clients');
    if (status !== 200) throw new CliError(`Hub zwrócił HTTP ${status}`, 1);
    const list = Array.isArray(json.clients) ? json.clients : [];
    ctx.out(`Klienci huba (${list.length}):`);
    const rows = list.map((c) => [
      c.id,
      c.name,
      c.kind,
      (c.scopes || []).join(','),
      c.source === 'paired' ? 'sparowany' : 'config.json',
      fmtDateTime(c.lastSeenAt),
      c.sse ? `${c.sse} poł.` : '',
    ]);
    for (const line of table(rows, ['ID', 'Nazwa', 'Rodzaj', 'Uprawnienia', 'Źródło', 'Ostatnio', 'SSE'])) ctx.out(line);
    ctx.out('Odwołanie sparowanego urządzenia: node src/cli.js clients revoke <id>');
    return 0;
  }
  if (sub === 'revoke') {
    const id = ctx.args[1];
    if (!id || !CLIENT_ID_RE.test(id)) throw new CliError('Podaj identyfikator klienta: node src/cli.js clients revoke <id> (lista: node src/cli.js clients)', 2);
    const access = hubAccess(ctx);
    const { status, json } = await hubCall(ctx, access, 'DELETE', `/api/clients/${encodeURIComponent(id)}`);
    if (status === 200) {
      ctx.out(`Odwołano dostęp klienta „${id}” – jego token przestał działać, otwarte połączenia zostały zamknięte.`);
      return 0;
    }
    if (status === 409) {
      const how = id === 'admin' ? 'zmień token administratora: node src/cli.js token' : 'usuń go z listy „clients” w config.json albo zmień jego token (node src/cli.js token --client ' + id + ')';
      throw new CliError(`Klient „${id}” pochodzi z config.json i nie można go odwołać przez API – ${how}, potem zrestartuj hub.`, 1);
    }
    if (status === 404) throw new CliError(`Nie ma klienta „${id}” (lista: node src/cli.js clients).`, 1);
    throw new CliError(`Hub zwrócił HTTP ${status}${json.error ? ` (${json.error})` : ''}`, 1);
  }
  throw new CliError('Użycie: node src/cli.js clients [list] | clients revoke <id>', 2);
}

async function cmdStatusPage(ctx) {
  const access = hubAccess(ctx);
  if (!(await hubIsUp(access.base))) throw new CliError(`Hub nie odpowiada pod ${access.base}.`, 1);
  if (ctx.platform !== 'darwin') {
    ctx.out(`Otwórz w przeglądarce ${access.base}/ i dopisz do adresu ?token= oraz wartość server.token z pliku ${ctx.configPath}`);
    return 0;
  }
  const url = `${access.base}/?token=${encodeURIComponent(access.token)}`;
  await new Promise((resolve, reject) => {
    const p = spawn('open', [url], { stdio: 'ignore', shell: false });
    p.once('error', reject);
    p.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`open: kod ${code}`))));
  }).catch((err) => {
    throw new CliError(`Nie udało się otworzyć przeglądarki (${err.message}).`, 1);
  });
  ctx.out('Otwarto stronę stanu huba w przeglądarce (adres zawiera token – nie udostępniaj go).');
  return 0;
}

// ---------------------------------------------------------------- hikconnect (§5.7)

/** What the user should do for a latch code (README, „Furtka przez Hik-Connect”). */
function hikConnectAdvice(code) {
  switch (code) {
    case 1013:
      return 'sprawdź login (e-mail lub numer telefonu z kierunkowym) i serwer regionu (door.hikconnect.apiUrl)';
    case 1014:
      return 'popraw hasło (Portal Usług albo config.json) – po zapisaniu nowego hasła blokada znika sama';
    case 1015:
      return 'zaloguj się raz w aplikacji Hik-Connect na telefonie (konto zablokowane lub wymaga captcha), odczekaj kilka minut, potem: node src/cli.js hikconnect --force';
    case 6002:
    case 6003:
      return 'w aplikacji Hik-Connect wyłącz weryfikację logowania i powiązanie terminala (ustawienia konta / bezpieczeństwa), potem: node src/cli.js hikconnect --force';
    default:
      return 'sprawdź login i hasło w aplikacji Hik-Connect, potem: node src/cli.js hikconnect --force';
  }
}

async function cmdHikConnect(ctx) {
  const { cfg, dir } = loadConfig(ctx.configPath);
  if (cfg.door.type !== 'hikconnect') {
    throw new CliError(
      `Furtka nie korzysta z Hik-Connect (door.type = ${cfg.door.type}). Ustaw "door": {"type": "hikconnect", "hikconnect": {"account": "…", "password": "…"}} (albo w Portalu Usług) i zrestartuj hub.`,
      2,
    );
  }
  const door = createDoor(cfg, { log: silentLog, configDir: dir, hikconnect: ctx.hikconnect || undefined });
  const force = ctx.opts.force === true;
  ctx.out(force ? 'Hik-Connect: wymuszona próba logowania (blokada po odrzuconym logowaniu zostaje zdjęta)…' : 'Hik-Connect: sprawdzam logowanie i listę zamków (furtka nie jest otwierana)…');
  const i = await door.check({ force });
  const dt = (ms) => (Number.isFinite(ms) ? fmtDateTime(ms) : 'nigdy');
  ctx.out(`  Stan:                 ${HC_STATUS_PL[i.status] || i.status}`);
  ctx.out(`  Konto:                ${i.account || '?'}`);
  ctx.out(`  Serwer:               ${i.baseUrl}`);
  ctx.out(`  Sesja:                ${i.session.valid ? `ważna do ${dt(i.session.expiresAt)}` : 'brak ważnej sesji'}`);
  ctx.out(`  Ostatnie logowanie:   ${dt(i.lastLoginAt)}`);
  if (i.latch) {
    ctx.out(`  Blokada logowania:    kod ${i.latch.code} od ${dt(i.latch.at)} – hub nie loguje się, dopóki nie zmienisz danych albo nie wymusisz próby`);
    ctx.out(`  Co zrobić:            ${hikConnectAdvice(i.latch.code)}`);
  }
  if (i.backoffUntil) ctx.out(`  Przerwa po błędzie:   do ${fmtTime(i.backoffUntil)} (serwer chwilowo niedostępny)`);
  ctx.out(`  Zamek:                ${i.lock ? `${i.lock.id}${i.lock.deviceName ? ` (${i.lock.deviceName})` : ''}` : cfg.door.hikconnect.lock ? cfg.door.hikconnect.lock : 'automatycznie – jedyny zamek na koncie (door.hikconnect.lock puste)'}`);
  if (i.locks.length) {
    ctx.out(`  Zamki na koncie (${i.locks.length}):`);
    for (const line of table(i.locks.map((l) => [l.id, l.deviceName || '', l.deviceType || '']), ['ID zamka', 'Urządzenie', 'Typ'])) ctx.out(`  ${line}`);
    if (i.locks.length > 1 && !cfg.door.hikconnect.lock) ctx.out('  Wpisz ID wybranego zamka w door.hikconnect.lock (Portal: „Hik-Connect – zamek”) i zrestartuj hub.');
  }
  if (i.error) ctx.out(`  Błąd:                 ${i.error}`);
  if (i.latch && !force) ctx.out('Po poprawieniu danych wymuś jedną próbę: node src/cli.js hikconnect --force');
  return i.status === 'ok' ? 0 : 1;
}

const COMMANDS = {
  help: cmdHelp,
  setup: cmdSetup,
  token: cmdToken,
  validate: cmdValidate,
  'tv-config': cmdTvConfig,
  check: cmdCheck,
  'watch-ring': cmdWatchRing,
  'homebridge-accessories': cmdHomebridgeAccessories,
  'homebridge-import-cameras': cmdImportCameras,
  status: cmdStatus,
  ring: cmdRing,
  pair: cmdPair,
  clients: cmdClients,
  healthz: cmdHealthz,
  'status-page': cmdStatusPage,
  hikconnect: cmdHikConnect,
};

/**
 * Runs one CLI command. io = { stdin, stdout, stderr, env, cwd, platform, arch, onInterrupt }
 * (all optional, default: the process). Resolves to the exit code; never rejects.
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    (io.stderr || process.stderr).write(`${err.message}\n`);
    return err.exitCode || 2;
  }
  let ctx;
  try {
    ctx = createContext(io, parsed);
  } catch (err) {
    (io.stderr || process.stderr).write(`Błąd: ${redact(err.message)}\n`);
    return 1;
  }
  const name = parsed.opts.help ? 'help' : parsed.cmd || 'help';
  const handler = COMMANDS[name];
  if (!handler) {
    ctx.err(`Nieznane polecenie: ${name}. Lista poleceń: node src/cli.js help`);
    return 2;
  }
  try {
    const code = await handler(ctx);
    return Number.isInteger(code) ? code : 0;
  } catch (err) {
    if (err instanceof ConfigError) {
      ctx.err('Błąd konfiguracji:');
      for (const p of err.problems) ctx.err(` - ${p}`);
      return 2;
    }
    if (err instanceof CliError) {
      ctx.err(err.message);
      return err.exitCode;
    }
    ctx.err(`Błąd: ${redact(err && err.message ? err.message : String(err))}`);
    return 1;
  } finally {
    ctx.close();
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().then((code) => {
    process.exitCode = code;
    // a lingering socket or child must never keep a finished command alive
    setTimeout(() => process.exit(code), 2000).unref();
  });
}
