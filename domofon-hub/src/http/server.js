// HTTP API (DESIGN.md §3, multi-client extension §12).
//
// createHttpServer({ cfg, controller, pipeline, log, bus?, timing?, clients?, pairing?, adminInfo? })
//   -> http.Server (not listening)
//
// Routing is driven by ROUTES (method, path template, scope). The same table is checked against
// docs/openapi.yaml by test/openapi.test.js, so every route handled here is documented and vice versa.
//
// Auth (§12.1): a token from the X-Domofon-Token header, the ?token= query or the /stream/<token>/
// path segment is compared timing-safely with every known token (ClientRegistry). Unknown token ->
// 401 {error:"unauthorized"}; a known token without the route's scope -> 403
// {error:"forbidden", need:"<scope>"}. Routes with scope null are public.
// The query and path token count only for GET/HEAD (EventSource, <img>, the stream URLs, the status
// page): POST/DELETE need the X-Domofon-Token header, which also forces a CORS preflight, so a
// cross-site form POST carrying a leaked ?token= can never open the door.
//
// CORS: the authenticated API answers with Access-Control-Allow-Origin: * (the Tizen app is a
// cross-origin page; the token is a header, never an ambient cookie). The public pairing/discovery
// routes (/api/info, /api/pair/*) send NO CORS headers and refuse any request whose Origin header is
// not the hub's own origin, so a drive-by web page on the LAN cannot find the hub or pair itself.
//
// §13.2 admin additions: GET/PUT /api/admin/config (ConfigAdmin), POST /api/admin/restart and
// GET /api/admin/logs (LogRing), given through the optional `admin` option
// ({config, restart({source, by, reason}), logs}); without it they answer 503 (logs: empty).
// X-Domofon-Actor (admin clients only, sanitized) names the person a client acts for: door/gate
// sources become api:<clientId>(<actor>)@<ip>, and ring/mosaic/restart/config log lines show it.
// §5.7: GET /api/admin/hikconnect and POST /api/admin/hikconnect/check use `admin.hikconnect` (the
// Hik-Connect door: info(), check({force})); without it (door type not hikconnect) both answer 404
// {error:"not-configured"}.
// Host names accepted for the hub's own origin: the publicUrl host, localhost, *.local, IP literals,
// host.docker.internal and server.allowedHosts.
// Hub 1.3.0: a door/gate switched off with door.enabled / gate.enabled false answers its commands with
// 404 {ok:false, error:"disabled", code:"DISABLED"} (the controller never calls the integration; a
// type "none" stays 404 {ok:false, error:"not-configured"}). GET /api/config door/gate.available is
// publicConfig's value AND controller.available(kind), the same as state.<dev>.available.

import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { publicConfig, VERSION } from '../config.js';
import { redact, registerSecret, silentLog } from '../log.js';
import { bus as defaultBus } from '../events.js';
import { renderStatusPage } from './status-page.js';
import { ClientRegistry, hasScope } from '../core/clients.js';
import { PairingManager } from '../core/pairing.js';
import { sanitizeLabel } from '../core/sanitize.js';

export const MAX_BODY = 64 * 1024;
export const SEGMENT_RE = /^seg_\d+\.ts$/;
export const API_VERSION = 1;
const CLIENT_LOG_MAX = 500;
export const ACTOR_MAX = 64;
export const ADMIN_LOGS_MAX = 1000;
const ADMIN_LOGS_DEFAULT = 200;
// Host names (besides publicUrl's host, localhost, *.local and IP literals) of the hub's own origin
export const BUILTIN_HUB_HOSTS = Object.freeze(['host.docker.internal']);
const CORS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'X-Domofon-Token, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
});
const DEFAULT_TIMING = Object.freeze({
  playlistWaitMs: 12000,
  frameWaitMs: 8000,
  pingMs: 15000,
  sseThrottleMs: 1000,
});
// public routes that must never be reachable from a foreign web page
const NO_CORS_PATHS = new Set(['/api/info', '/api/pair/request', '/api/pair/status/{requestId}']);
const STATUS_PAGE_CSP =
  "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'";

/**
 * Every route the server handles. scope null = public (no token). HEAD is served like GET and
 * OPTIONS (CORS preflight) is answered for every path; neither is listed.
 */
export const ROUTES = Object.freeze(
  [
    { method: 'GET', path: '/healthz', scope: null },
    { method: 'GET', path: '/api/info', scope: null },
    { method: 'POST', path: '/api/pair/request', scope: null },
    { method: 'GET', path: '/api/pair/status/{requestId}', scope: null },
    { method: 'GET', path: '/', scope: 'view' },
    { method: 'GET', path: '/api/state', scope: 'view' },
    { method: 'GET', path: '/api/config', scope: 'view' },
    { method: 'GET', path: '/api/me', scope: 'view' },
    { method: 'GET', path: '/api/events', scope: 'view' },
    { method: 'GET', path: '/api/snapshot.jpg', scope: 'view' },
    { method: 'POST', path: '/api/client-log', scope: 'view' },
    { method: 'GET', path: '/api/client-log', scope: 'admin' },
    { method: 'POST', path: '/api/door/open', scope: 'control' },
    { method: 'POST', path: '/api/gate/toggle', scope: 'control' },
    { method: 'POST', path: '/api/gate/open', scope: 'control' },
    { method: 'POST', path: '/api/gate/close', scope: 'control' },
    { method: 'POST', path: '/api/ring', scope: 'ring' },
    { method: 'POST', path: '/api/mosaic/start', scope: 'admin' },
    { method: 'POST', path: '/api/mosaic/stop', scope: 'admin' },
    { method: 'POST', path: '/api/pair/approve', scope: 'admin' },
    { method: 'POST', path: '/api/pair/reject', scope: 'admin' },
    { method: 'GET', path: '/api/clients', scope: 'admin' },
    { method: 'DELETE', path: '/api/clients/{id}', scope: 'admin' },
    { method: 'GET', path: '/api/admin/config', scope: 'admin' },
    { method: 'PUT', path: '/api/admin/config', scope: 'admin' },
    { method: 'POST', path: '/api/admin/restart', scope: 'admin' },
    { method: 'GET', path: '/api/admin/logs', scope: 'admin' },
    { method: 'GET', path: '/api/admin/hikconnect', scope: 'admin' },
    { method: 'POST', path: '/api/admin/hikconnect/check', scope: 'admin' },
    { method: 'GET', path: '/stream/{token}/index.m3u8', scope: 'view' },
    { method: 'GET', path: '/stream/{token}/live.ts', scope: 'view' },
    { method: 'GET', path: '/stream/{token}/{segment}', scope: 'view' },
  ].map((r) => Object.freeze(r)),
);

function compileRoutes(routes) {
  const groups = [];
  const byPath = new Map();
  for (const r of routes) {
    let g = byPath.get(r.path);
    if (!g) {
      const params = [];
      const re = new RegExp(
        '^' +
          r.path.replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === '{' || ch === '}' ? ch : `\\${ch}`)).replace(/\{(\w+)\}/g, (_, name) => {
            params.push(name);
            return '([^/]+)';
          }) +
          '$',
      );
      g = { path: r.path, re, params, methods: {}, public: true };
      byPath.set(r.path, g);
      groups.push(g);
    }
    g.methods[r.method] = r;
    if (r.scope) g.public = false;
  }
  // literal paths first, then templates with parameters (fewest first)
  return groups.sort((a, b) => a.params.length - b.params.length);
}

const ROUTE_GROUPS = compileRoutes(ROUTES);

/** Finds the route group for a path: {group, params} or null. */
export function matchRoute(pathname) {
  for (const g of ROUTE_GROUPS) {
    const m = g.re.exec(pathname);
    if (m) {
      const params = {};
      g.params.forEach((name, i) => {
        params[name] = m[i + 1];
      });
      return { group: g, params };
    }
  }
  return null;
}

class HttpError extends Error {
  constructor(status, error) {
    super(error);
    this.status = status;
    this.error = error;
  }
}

function sendJson(res, status, obj, headers = {}) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY) {
      req.resume();
      reject(new HttpError(413, 'payload-too-large'));
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (c) => {
      if (failed) return;
      size += c.length;
      if (size > MAX_BODY) {
        failed = true;
        chunks.length = 0;
        reject(new HttpError(413, 'payload-too-large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!failed) {
        failed = true;
        reject(err);
      }
    });
  });
}

function parseJson(buf, { required = false } = {}) {
  const text = buf.toString('utf8').trim();
  if (!text) {
    if (required) throw new HttpError(400, 'bad-json');
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    if (required) throw new HttpError(400, 'bad-json');
    return {};
  }
}

function clientIp(req) {
  const a = req.socket?.remoteAddress || '?';
  return a.startsWith('::ffff:') ? a.slice(7) : a;
}

function cmdStatus(r) {
  if (r.ok) return 200;
  switch (r.code) {
    case 'BUSY':
    case 'NOT_SUPPORTED':
      return 409;
    case 'TOO_FAST':
      return 429;
    case 'NOT_CONFIGURED':
    case 'DISABLED': // hub 1.3.0: door.enabled / gate.enabled false (older clients read 404 as "not configured")
      return 404;
    case 'BAD_COMMAND':
      return 400;
    default:
      return 502;
  }
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** The request path for log lines: stream tokens and pairing request ids are bearer secrets. */
export function redactPath(u) {
  return redact(String(u || ''))
    .replace(/^\/stream\/[^/?#]+/, '/stream/***')
    .replace(/^\/api\/pair\/status\/[^/?#]+/, '/api/pair/status/***');
}

function retryAfter(ms) {
  return String(Math.max(1, Math.ceil(ms / 1000)));
}

/** §13.2.8 X-Domofon-Actor: at most 64 characters, no control, format or bidi characters; null if empty. */
export function sanitizeActor(value) {
  return sanitizeLabel(Array.isArray(value) ? value.join(', ') : value, ACTOR_MAX);
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * @param {object} o
 * @param {object} o.cfg normalized config
 * @param {object} o.controller Controller
 * @param {object} o.pipeline MosaicPipeline
 * @param {object} [o.log]
 * @param {object} [o.bus] defaults to controller.bus, then the global bus
 * @param {object} [o.timing] test overrides: playlistWaitMs, frameWaitMs, pingMs, sseThrottleMs
 * @param {ClientRegistry} [o.clients] default: an in-memory registry built from cfg
 * @param {PairingManager} [o.pairing] default: a manager on `clients`
 * @param {() => object} [o.adminInfo] extra keys merged into the admin's state (host / mDNS status)
 * @param {object} [o.admin] §13.2: { config?: ConfigAdmin, restart?: ({source, by, reason}) => void, logs?: LogRing,
 *                            hikconnect?: Hik-Connect door (§5.7) }
 */
export function createHttpServer({ cfg, controller, pipeline, log = silentLog, bus, timing = {}, clients, pairing, adminInfo, admin = {} }) {
  const T = { ...DEFAULT_TIMING, ...timing };
  const token = String(cfg.server.token || '');
  if (token.length < 24) throw new Error('server.token missing or too short');
  registerSecret(token);
  const events = bus || controller?.bus || defaultBus;
  const ownClients = !clients;
  const registry = clients || new ClientRegistry({ cfg, log });
  const ownPairing = !pairing;
  const pair = pairing || new PairingManager({ clients: registry, bus: events, log });
  const clientLog = [];
  const webhookEnabled = (cfg.ring?.sources || []).some((s) => s.type === 'webhook');
  const statusHtml = renderStatusPage({ title: cfg.ui?.title || 'Domofon', version: VERSION });

  // long-lived responses (SSE, live.ts) per client id, closed when the client is revoked
  const live = new Map();
  function trackLive(id, res) {
    if (res.destroyed || res.closed || res.writableEnded) return; // 'close' already fired: nothing to track
    let set = live.get(id);
    if (!set) live.set(id, (set = new Set()));
    set.add(res);
    res.once('close', () => {
      set.delete(res);
      if (!set.size && live.get(id) === set) live.delete(id);
    });
  }
  const onRevoked = (id) => {
    for (const res of live.get(id) || []) res.destroy();
    live.delete(id);
  };
  const onClientsChange = () => events.emit('state-changed');
  registry.on('revoked', onRevoked);
  registry.on('change', onClientsChange);

  function authenticate(req, url, pathToken) {
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    const cands = readOnly ? [req.headers['x-domofon-token'], url.searchParams.get('token'), pathToken] : [req.headers['x-domofon-token']];
    for (const cand of cands) {
      if (typeof cand !== 'string' || cand === '') continue;
      const client = registry.authenticate(cand);
      if (client) return { client, token: cand };
    }
    return null;
  }

  function stateFor(client) {
    const s = controller.state();
    if (hasScope(client, 'admin')) {
      s.clients = registry.list();
      s.pairing = { pending: pair.pending() };
      if (typeof adminInfo === 'function') {
        try {
          Object.assign(s, adminInfo() || {});
        } catch (err) {
          log.warn(`stan (admin): ${redact(err.message)}`);
        }
      }
    }
    return s;
  }

  function sourceOf(ctx) {
    if (ctx.actor) return `api:${ctx.client.id}(${ctx.actor})@${ctx.ip}`;
    return ctx.client.builtin ? `api:${ctx.ip}` : `api:${ctx.client.id}@${ctx.ip}`;
  }
  const adminHooks = isPlainObject(admin) ? admin : {};

  // ------------------------------------------------------------ handlers

  async function commandResponse(res, promise) {
    const r = await promise;
    const status = cmdStatus(r);
    const headers = {};
    if (status === 429 && r.retryAfterMs) headers['Retry-After'] = retryAfter(r.retryAfterMs);
    if (r.ok) {
      const body = { ok: true, ms: r.ms };
      if (r.state) body.state = r.state;
      sendJson(res, 200, body, headers);
    } else {
      sendJson(res, status, { ok: false, error: r.error || 'error', ...(r.code ? { code: r.code } : {}) }, headers);
    }
  }

  function handleEvents({ req, res, client }) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true, 30000);
    const isAdmin = hasScope(client, 'admin');
    let closed = false;
    const send = (event, data) => {
      if (closed) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch {
        cleanup();
      }
    };
    let lastStateAt = 0;
    let pending = null;
    const sendState = () => {
      lastStateAt = Date.now();
      try {
        send('state', stateFor(client));
      } catch (err) {
        log.warn(`SSE state: ${err.message}`);
      }
    };
    const onState = () => {
      if (closed || pending) return;
      const wait = T.sseThrottleMs - (Date.now() - lastStateAt);
      if (wait <= 0) sendState();
      else {
        pending = setTimeout(() => {
          pending = null;
          sendState();
        }, wait);
      }
    };
    const onRing = (ev) => send('ring', { at: ev.at, source: ev.source });
    const onAction = (ev) =>
      send('action', { kind: ev.kind, cmd: ev.cmd, ok: ev.ok, error: ev.error ?? null, at: ev.at, source: ev.source, ms: ev.ms });
    const onPair = (ev) => send('pair', ev);
    events.on('state-changed', onState);
    events.on('ring', onRing);
    events.on('action', onAction);
    if (isAdmin) {
      events.on('pair-request', onPair);
      events.on('pair-update', onPair);
    }
    registry.sseOpened(client.id);
    trackLive(client.id, res);
    const unwatch = typeof controller.watch === 'function' ? controller.watch() : () => {};
    const ping = setInterval(() => {
      if (!closed) {
        try {
          res.write(': ping\n\n');
        } catch {
          cleanup();
        }
      }
    }, T.pingMs);
    function cleanup() {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      clearTimeout(pending);
      events.off('state-changed', onState);
      events.off('ring', onRing);
      events.off('action', onAction);
      events.off('pair-request', onPair);
      events.off('pair-update', onPair);
      registry.sseClosed(client.id);
      unwatch();
    }
    res.on('close', cleanup);
    res.write('retry: 3000\n\n');
    sendState();
  }

  async function handleSnapshot({ res }) {
    pipeline.touch();
    if (!pipeline.isRunning()) await pipeline.start('snapshot');
    const ok = await pipeline.waitForFrame(T.frameWaitMs);
    if (!ok) return sendJson(res, 503, { error: 'no-frame' }, { 'Retry-After': '1' });
    let jpg;
    try {
      jpg = await pipeline.snapshotJpeg();
    } catch (err) {
      log.warn(`snapshot: ${err.message}`);
      return sendJson(res, 503, { error: 'snapshot-failed' }, { 'Retry-After': '1' });
    }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpg.length, 'Cache-Control': 'no-store' });
    res.end(jpg);
  }

  async function handlePlaylist({ res }) {
    pipeline.touch();
    if (!pipeline.isRunning()) await pipeline.start('hls');
    const ok = await pipeline.waitForPlaylist(2, T.playlistWaitMs);
    if (!ok) return sendJson(res, 503, { error: 'stream-not-ready' }, { 'Retry-After': '1' });
    let body;
    try {
      body = await fsp.readFile(path.join(pipeline.hlsDir, 'index.m3u8'));
    } catch {
      return sendJson(res, 503, { error: 'stream-not-ready' }, { 'Retry-After': '1' });
    }
    pipeline.touch();
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  }

  async function handleSegment({ res, params }) {
    const name = safeDecode(params.segment);
    if (!SEGMENT_RE.test(name)) return sendJson(res, 404, { error: 'not-found' });
    pipeline.touch();
    let body;
    try {
      body = await fsp.readFile(path.join(pipeline.hlsDir, name));
    } catch {
      return sendJson(res, 404, { error: 'not-found' });
    }
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': body.length, 'Cache-Control': 'no-cache' });
    res.end(body);
  }

  async function handleLiveTs({ req, res, client }) {
    pipeline.touch();
    if (!pipeline.isRunning()) await pipeline.start('ts');
    // the client may have gone away during a cold start: its 'close' has fired already
    if (res.destroyed || res.closed || req.socket.destroyed) return;
    if (!pipeline.isRunning()) return sendJson(res, 503, { error: 'stream-not-ready' }, { 'Retry-After': '1' });
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-cache, no-store', Connection: 'keep-alive' });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.flushHeaders();
    trackLive(client.id, res);
    const unsub = pipeline.addTsClient(res);
    res.on('close', unsub);
  }

  function serveStatusPage({ res }) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(statusHtml),
      'Cache-Control': 'no-store',
      'Content-Security-Policy': STATUS_PAGE_CSP,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(statusHtml);
  }

  function pairResult(res, r, okBody) {
    if (r.ok) return sendJson(res, 200, okBody(r));
    const headers = r.status === 429 && r.retryAfterMs ? { 'Retry-After': retryAfter(r.retryAfterMs) } : {};
    const body = { ok: false, error: r.error };
    if (r.state) body.state = r.state;
    return sendJson(res, r.status || 400, body, headers);
  }

  const handlers = {
    'GET /healthz': ({ res }) => sendJson(res, 200, { ok: true, version: VERSION }),
    'GET /api/info': ({ res }) =>
      sendJson(res, 200, { service: 'domofon', name: cfg.ui?.title || 'Domofon', version: VERSION, api: API_VERSION, pairing: true }),
    'POST /api/pair/request': ({ res, body, ip }) => {
      const j = parseJson(body, { required: true });
      if (!j || typeof j !== 'object' || Array.isArray(j)) throw new HttpError(400, 'bad-json');
      const r = pair.request({ name: j.name, kind: j.kind, ip });
      if (!r.ok) {
        const headers = r.status === 429 && r.retryAfterMs ? { 'Retry-After': retryAfter(r.retryAfterMs) } : {};
        return sendJson(res, r.status, { error: r.error }, headers);
      }
      return sendJson(res, 200, { requestId: r.requestId, code: r.code, expiresInSec: r.expiresInSec });
    },
    'GET /api/pair/status/{requestId}': ({ res, params }) => {
      const r = pair.status(safeDecode(params.requestId));
      if (!r.ok) return sendJson(res, r.status, { error: r.error });
      return sendJson(res, 200, r.body);
    },
    'GET /': serveStatusPage,
    'GET /api/state': ({ res, client }) => {
      if (typeof controller.poke === 'function') controller.poke();
      sendJson(res, 200, stateFor(client));
    },
    'GET /api/config': ({ res, token: own }) => {
      const pub = publicConfig(cfg);
      // hub 1.3.0: a button is available only when the hub really built the integration too
      if (typeof controller.available === 'function') {
        for (const k of ['door', 'gate']) pub[k].available = pub[k].available && controller.available(k) === true;
      }
      // the stream paths carry the caller's own token, never another client's
      return sendJson(res, 200, {
        ...pub,
        stream: {
          hls: `/stream/${encodeURIComponent(own)}/index.m3u8`,
          ts: `/stream/${encodeURIComponent(own)}/live.ts`,
          preferred: cfg.ui.stream,
        },
      });
    },
    'GET /api/me': ({ res, client }) => sendJson(res, 200, registry.me(client)),
    'GET /api/events': handleEvents,
    'GET /api/snapshot.jpg': handleSnapshot,
    'GET /api/client-log': ({ res }) => sendJson(res, 200, { lines: clientLog.slice() }),
    'POST /api/client-log': ({ res, body, ip }) => {
      const j = parseJson(body, { required: true });
      if (!j || !Array.isArray(j.lines)) throw new HttpError(400, 'bad-request');
      const at = new Date().toISOString();
      let n = 0;
      for (const raw of j.lines.slice(-CLIENT_LOG_MAX)) {
        const line = redact(String(typeof raw === 'string' ? raw : JSON.stringify(raw)).slice(0, 2000));
        clientLog.push(`${at} ${ip} ${line}`);
        log.debug(`[tv ${ip}] ${line}`);
        n++;
      }
      if (clientLog.length > CLIENT_LOG_MAX) clientLog.splice(0, clientLog.length - CLIENT_LOG_MAX);
      sendJson(res, 200, { ok: true, count: n });
    },
    'POST /api/door/open': async (ctx) => {
      if (cfg.door.type === 'none') return sendJson(ctx.res, 404, { ok: false, error: 'not-configured' });
      return commandResponse(ctx.res, controller.openDoor(sourceOf(ctx)));
    },
    'POST /api/ring': (ctx) => {
      if (!webhookEnabled) return sendJson(ctx.res, 404, { ok: false, error: 'webhook-disabled' });
      if (ctx.actor) log.info(`dzwonek przez API na żądanie ${sourceOf(ctx)}`);
      const accepted = controller.ring('webhook');
      sendJson(ctx.res, 200, { ok: true, accepted: !!accepted });
    },
    'POST /api/mosaic/start': async (ctx) => {
      if (ctx.actor) log.info(`mozaika: start na żądanie ${sourceOf(ctx)}`);
      pipeline.touch();
      await pipeline.start('api');
      pipeline.touch();
      sendJson(ctx.res, 200, { ok: true });
    },
    'POST /api/mosaic/stop': async (ctx) => {
      if (ctx.actor) log.info(`mozaika: stop na żądanie ${sourceOf(ctx)}`);
      await pipeline.stop('api');
      sendJson(ctx.res, 200, { ok: true });
    },
    'POST /api/pair/approve': ({ res, body }) => {
      const j = parseJson(body, { required: true });
      const r = pair.approve({ requestId: j.requestId, code: j.code, scopes: j.scopes });
      return pairResult(res, r, (x) => ({ ok: true, clientId: x.clientId, name: x.name, kind: x.kind, scopes: x.scopes }));
    },
    'POST /api/pair/reject': ({ res, body }) => {
      const j = parseJson(body, { required: true });
      return pairResult(res, pair.reject({ requestId: j.requestId, code: j.code }), () => ({ ok: true }));
    },
    'GET /api/clients': ({ res }) => sendJson(res, 200, { clients: registry.list() }),
    'DELETE /api/clients/{id}': ({ res, params }) => {
      const id = safeDecode(params.id);
      const r = registry.revoke(id);
      if (r.ok) return sendJson(res, 200, { ok: true, id });
      if (r.code === 'CONFIG') return sendJson(res, 409, { ok: false, error: 'config-client' });
      return sendJson(res, 404, { ok: false, error: 'not-found' });
    },
    // §13.2.3–§13.2.6
    'GET /api/admin/config': ({ res }) => {
      if (!adminHooks.config) return sendJson(res, 503, { error: 'not-available' });
      const r = adminHooks.config.read();
      return sendJson(res, r.status, r.body);
    },
    'PUT /api/admin/config': async (ctx) => {
      if (!adminHooks.config) return sendJson(ctx.res, 503, { error: 'not-available' });
      const j = parseJson(ctx.body, { required: true });
      if (!isPlainObject(j)) throw new HttpError(400, 'bad-json');
      const by = sourceOf(ctx);
      const r = await adminHooks.config.apply({ patch: j.patch, source: j.source, baseRevision: j.baseRevision, dryRun: j.dryRun, by });
      if (!r.restart) return sendJson(ctx.res, r.status, r.body);
      const canRestart = typeof adminHooks.restart === 'function';
      sendJson(ctx.res, 200, { ...r.body, restarting: canRestart });
      if (canRestart) adminHooks.restart({ source: r.source || 'api', by, reason: 'config' });
      else log.warn('konfiguracja zapisana – zmiany zaczną działać po restarcie huba');
      return undefined;
    },
    'POST /api/admin/restart': (ctx) => {
      if (typeof adminHooks.restart !== 'function') return sendJson(ctx.res, 503, { ok: false, error: 'not-available' });
      const by = sourceOf(ctx);
      sendJson(ctx.res, 202, { ok: true });
      adminHooks.restart({ source: by, by, reason: 'api' });
      return undefined;
    },
    'GET /api/admin/logs': ({ res, url }) => {
      const q = url.searchParams;
      let after = null;
      let limit = ADMIN_LOGS_DEFAULT;
      if (q.has('after')) {
        const a = q.get('after');
        if (!/^\d{1,15}$/.test(a)) throw new HttpError(400, 'bad-request');
        after = Number(a);
      }
      if (q.has('limit')) {
        const l = q.get('limit');
        if (!/^\d{1,9}$/.test(l) || Number(l) < 1) throw new HttpError(400, 'bad-request');
        limit = Math.min(Number(l), ADMIN_LOGS_MAX);
      }
      const ring = adminHooks.logs;
      if (!ring || typeof ring.read !== 'function') return sendJson(res, 200, { lines: [], last: 0, gap: false, more: false });
      return sendJson(res, 200, ring.read({ after, limit }));
    },
    // §5.7 Hik-Connect door (admin): masked status, session, latch/back-off, locks found
    'GET /api/admin/hikconnect': ({ res }) => {
      const hc = adminHooks.hikconnect;
      if (!hc || typeof hc.info !== 'function') return sendJson(res, 404, { error: 'not-configured' });
      return sendJson(res, 200, hc.info());
    },
    'POST /api/admin/hikconnect/check': async (ctx) => {
      const hc = adminHooks.hikconnect;
      if (!hc || typeof hc.check !== 'function') return sendJson(ctx.res, 404, { error: 'not-configured' });
      const j = ctx.body.length && ctx.body.toString('utf8').trim() ? parseJson(ctx.body, { required: true }) : {};
      if (!isPlainObject(j)) throw new HttpError(400, 'bad-json');
      if (j.force !== undefined && j.force !== null && typeof j.force !== 'boolean') {
        return sendJson(ctx.res, 400, { error: 'bad-request', field: 'force' });
      }
      const force = j.force === true;
      log.info(`Hik-Connect: sprawdzenie połączenia${force ? ' z wymuszonym logowaniem' : ''} na żądanie ${sourceOf(ctx)}`);
      const info = await hc.check({ force });
      return sendJson(ctx.res, 200, info);
    },
    'GET /stream/{token}/index.m3u8': handlePlaylist,
    'GET /stream/{token}/live.ts': handleLiveTs,
    'GET /stream/{token}/{segment}': handleSegment,
  };
  for (const cmd of ['toggle', 'open', 'close']) {
    handlers[`POST /api/gate/${cmd}`] = async (ctx) => {
      if (cfg.gate.type === 'none') return sendJson(ctx.res, 404, { ok: false, error: 'not-configured' });
      parseJson(ctx.body); // {confirm:true} is accepted and ignored (confirmation happens in the UI)
      return commandResponse(ctx.res, controller.gate(cmd, sourceOf(ctx)));
    };
  }
  // the route table and the handlers must match exactly (also checked against openapi.yaml)
  {
    const keys = new Set(ROUTES.map((r) => `${r.method} ${r.path}`));
    for (const k of keys) if (!handlers[k]) throw new Error(`no handler for route ${k}`);
    for (const k of Object.keys(handlers)) if (!keys.has(k)) throw new Error(`handler without route ${k}`);
  }

  let publicOrigin = null;
  let publicHost = null;
  try {
    const pu = new URL(cfg.server.publicUrl);
    publicOrigin = pu.origin;
    publicHost = pu.hostname.toLowerCase();
  } catch { /* no usable publicUrl */ }
  // §13.2.9: host.docker.internal (the Portal bridge container) and server.allowedHosts
  const extraHosts = new Set([
    ...BUILTIN_HUB_HOSTS,
    ...(Array.isArray(cfg.server.allowedHosts) ? cfg.server.allowedHosts : []).filter((x) => typeof x === 'string').map((x) => x.trim().toLowerCase()),
  ]);
  // Host names a page of the hub itself can have. A DNS-rebinding page has its own domain as Host
  // (and as Origin), so "Origin equals http://<Host>" alone would let it through.
  function hubHostName(host) {
    const h = String(host).toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
    return (
      h === publicHost ||
      h === 'localhost' ||
      extraHosts.has(h) ||
      h.endsWith('.local') ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(h) ||
      h.includes(':')
    );
  }
  function ownOrigin(req, origin) {
    if (origin === publicOrigin) return true;
    const host = req.headers.host;
    if (typeof host !== 'string' || host === '' || !hubHostName(host)) return false;
    return origin === `http://${host}` || origin === `https://${host}`;
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
      return sendJson(res, 400, { error: 'bad-request' });
    }
    const m = matchRoute(url.pathname);
    const noCors = !!(m && NO_CORS_PATHS.has(m.group.path));
    if (!noCors) for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, noCors ? {} : { 'Access-Control-Max-Age': '600' });
      res.end();
      return;
    }
    if (noCors && typeof req.headers.origin === 'string' && !ownOrigin(req, req.headers.origin)) {
      req.resume();
      return sendJson(res, 403, { error: 'forbidden-origin' });
    }
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const ip = clientIp(req);
    let ctx = { req, res, url, ip, params: m ? m.params : {}, client: null, token: null, body: Buffer.alloc(0) };
    if (!m || !m.group.public) {
      const pathToken = m && m.params.token !== undefined ? safeDecode(m.params.token) : null;
      const auth = authenticate(req, url, pathToken);
      if (!auth) {
        req.resume();
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      registry.touch(auth.client);
      // §13.2.8 on-behalf-of: only admin clients may name the person they act for
      const actor = hasScope(auth.client, 'admin') ? sanitizeActor(req.headers['x-domofon-actor']) : null;
      ctx = { ...ctx, client: auth.client, token: auth.token, actor };
    }
    if (!m) {
      req.resume();
      return sendJson(res, 404, { error: 'not-found' });
    }
    const spec = m.group.methods[method];
    if (!spec) {
      req.resume();
      return sendJson(res, 405, { error: 'method-not-allowed' }, { Allow: Object.keys(m.group.methods).join(', ') });
    }
    if (spec.scope && !hasScope(ctx.client, spec.scope)) {
      req.resume();
      return sendJson(res, 403, { error: 'forbidden', need: spec.scope });
    }
    if (method === 'POST' || method === 'PUT') ctx.body = await readBody(req);
    else req.resume();
    return handlers[`${spec.method} ${spec.path}`](ctx);
  }

  const server = http.createServer((req, res) => {
    const t0 = Date.now();
    res.once('close', () => {
      log.debug(`${req.method} ${redactPath(req.url)} -> ${res.statusCode} (${Date.now() - t0} ms)`);
    });
    handle(req, res).catch((err) => {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.error }, err.status === 413 ? { Connection: 'close' } : {});
        return;
      }
      log.error(`HTTP ${req.method} ${redactPath(req.url)}: ${redact(err.stack || err.message)}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
      else res.destroy();
    });
  });
  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });
  server.on('close', () => {
    registry.off('revoked', onRevoked);
    registry.off('change', onClientsChange);
    if (ownPairing) pair.stop();
    if (ownClients) registry.close();
  });
  server.domofon = Object.freeze({ clients: registry, pairing: pair });
  return server;
}
