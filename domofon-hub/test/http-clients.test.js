// HTTP API with several clients (DESIGN.md §12.1–§12.3): 401 vs 403 per scope, /api/me, /api/info,
// admin-only state keys, the pairing flow end to end, revocation, clients.json across a restart.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createHttpServer, ROUTES, redactPath } from '../src/http/server.js';
import { Controller } from '../src/core/controller.js';
import { ClientRegistry, CLIENTS_FILE } from '../src/core/clients.js';
import { PairingManager } from '../src/core/pairing.js';
import { normalizeConfig, VERSION } from '../src/config.js';
import { createBus } from '../src/events.js';
import { memoryLogger } from '../src/log.js';
import { TsFanout } from '../src/mosaic/ts-fanout.js';
import { waitFor } from './mocks/util.js';

const ADMIN = 'mc-admin-token-0123456789abcdefghij';
const TOKENS = {
  view: 'mc-view-token-0123456789abcdefghijk',
  control: 'mc-ctrl-token-0123456789abcdefghijk',
  ring: 'mc-ring-token-0123456789abcdefghijk',
  tv: 'mc-tvtv-token-0123456789abcdefghijk',
};

class FakePipeline extends EventEmitter {
  constructor(hlsDir) {
    super();
    this.hlsDir = hlsDir;
    this.running = false;
    this.fanout = new TsFanout();
  }
  async start() {
    this.running = true;
  }
  async stop() {
    this.running = false;
    this.fanout.closeAll();
  }
  touch() {}
  isRunning() {
    return this.running;
  }
  async waitForPlaylist() {
    return true;
  }
  async waitForFrame() {
    return true;
  }
  async snapshotJpeg() {
    return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  }
  addTsClient(res) {
    return this.fanout.addClient(res);
  }
  state() {
    return { running: this.running, cameras: [] };
  }
}

function makeCfg() {
  return normalizeConfig({
    server: { token: ADMIN, port: 0, bind: '127.0.0.1' },
    cameras: [{ url: '' }, { url: '' }, { url: '' }],
    door: { type: 'http', http: { url: 'http://127.0.0.1:1/never' } },
    gate: { type: 'http', http: { toggle: { url: 'http://127.0.0.1:1/never' } } },
    ring: { cooldownSec: 0, sources: [{ type: 'webhook' }] },
    ui: { title: 'Domofon Test' },
    clients: [
      { id: 'viewer', name: 'Telefon', kind: 'web', token: TOKENS.view, scopes: ['view'] },
      { id: 'controller', kind: 'automation', token: TOKENS.control, scopes: ['control'] },
      { id: 'ringer', kind: 'automation', token: TOKENS.ring, scopes: ['ring'] },
      { id: 'samsung-tv', name: 'Samsung TV', kind: 'tizen', token: TOKENS.tv, scopes: ['view', 'control'] },
    ],
  });
}

async function startServer({ stateDir, pairTiming = {}, log = memoryLogger('debug') } = {}) {
  const cfg = makeCfg();
  const hlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-mc-'));
  fs.writeFileSync(path.join(hlsDir, 'index.m3u8'), '#EXTM3U\n');
  fs.writeFileSync(path.join(hlsDir, 'seg_000001.ts'), Buffer.alloc(188, 0x47));
  const bus = createBus();
  const pipeline = new FakePipeline(hlsDir);
  const door = { calls: 0, open: async () => ({ ok: true, ms: 1, n: ++door.calls }), state: () => ({ type: 'http', error: null }) };
  const gate = { toggle: async () => ({ ok: true }), open: async () => ({ ok: true }), close: async () => ({ ok: true }), getState: async () => 'unknown', state: () => ({ type: 'http' }) };
  const controller = new Controller({ cfg, bus, pipeline, door, gate, displays: [], ringSources: [], timing: { minIntervalMs: 0 } });
  const clients = new ClientRegistry({ cfg, stateDir, log });
  clients.load();
  const pairing = new PairingManager({ clients, bus, log, timing: { sweepMs: 20, ...pairTiming } });
  const server = createHttpServer({ cfg, controller, pipeline, log, bus, clients, pairing, timing: { sseThrottleMs: 20 }, adminInfo: () => ({ host: { test: true } }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    server,
    clients,
    pairing,
    controller,
    door,
    log,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      pairing.stop();
      clients.close();
      await controller.stop();
      fs.rmSync(hlsDir, { recursive: true, force: true });
    },
  };
}

function request(port, method, rawPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: rawPath, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json;
        try {
          json = JSON.parse(buf.toString());
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

const H = (tok) => (tok ? { 'X-Domofon-Token': tok, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' });

function openSse(port, tok) {
  const events = [];
  let ended = false;
  let buf = '';
  const req = http.get({ host: '127.0.0.1', port, path: `/api/events?token=${encodeURIComponent(tok)}`, agent: false }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = null;
        let data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) event = line.slice(7);
          else if (line.startsWith('data: ')) data += line.slice(6);
        }
        if (event) events.push({ event, data: JSON.parse(data) });
      }
    });
    res.on('close', () => (ended = true));
    res.on('error', () => {});
  });
  req.on('error', () => {});
  return {
    events,
    get ended() {
      return ended;
    },
    close: () => req.destroy(),
  };
}

let S;
let stateDir;
before(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-mc-state-'));
  S = await startServer({ stateDir, pairTiming: { ipIntervalMs: 0 } }); // the limit itself is tested on its own server
});
after(async () => {
  await S.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- scopes

// one request per route, with a body that is harmless for that route
function sample(route) {
  const p = route.path
    .replace('{requestId}', 'f'.repeat(32))
    .replace('{id}', 'no-such-client')
    .replace('{segment}', 'seg_000001.ts');
  const body = route.method === 'POST' ? (route.path === '/api/client-log' ? { lines: ['x'] } : route.path === '/api/pair/request' ? { name: 'Scope test', kind: 'other' } : {}) : undefined;
  return { method: route.method === 'GET' && /events|live\.ts/.test(route.path) ? 'HEAD' : route.method, path: p, body };
}

test('scopes: every route gives 401 without a token, 403 without its scope, and passes with it', async () => {
  const who = { view: ['view'], control: ['control'], ring: ['ring'], tv: ['view', 'control'] };
  for (const route of ROUTES) {
    const s = sample(route);
    const withTok = (tok) => (s.path.includes('{token}') ? s.path.replace('{token}', tok) : s.path);
    if (route.scope === null) {
      const r = await request(S.port, s.method, s.path, { headers: H(null), body: s.body });
      assert.notEqual(r.status, 401, `${route.method} ${route.path} is public`);
      assert.notEqual(r.status, 403);
      continue;
    }
    const isStream = route.path.startsWith('/stream/');
    // no token (and a wrong stream token) -> 401
    const r0 = await request(S.port, s.method, withTok('x'.repeat(ADMIN.length)), { headers: H(null), body: s.body });
    assert.equal(r0.status, 401, `${route.method} ${route.path} without a token`);
    if (s.method !== 'HEAD') assert.deepEqual(r0.json, { error: 'unauthorized' });
    for (const [name, tok] of Object.entries(TOKENS)) {
      const has = who[name].includes(route.scope);
      const r = await request(S.port, s.method, withTok(tok), { headers: isStream ? H(null) : H(tok), body: s.body });
      if (has) {
        assert.ok(r.status !== 401 && r.status !== 403, `${name} -> ${route.method} ${route.path}: ${r.status} ${r.body}`);
      } else {
        assert.equal(r.status, 403, `${name} -> ${route.method} ${route.path}`);
        if (s.method !== 'HEAD') assert.deepEqual(r.json, { error: 'forbidden', need: route.scope });
      }
    }
    const ra = await request(S.port, s.method, withTok(ADMIN), { headers: isStream ? H(null) : H(ADMIN), body: s.body });
    assert.ok(ra.status !== 401 && ra.status !== 403, `admin -> ${route.method} ${route.path}: ${ra.status}`);
  }
  // a pair request was made by the public-route loop; keep the rest of the file independent
  for (const p of S.pairing.pending()) S.pairing.reject({ requestId: p.requestId });
});

test('scopes: view-only client gets 403 on door and gate, and the door is never called', async () => {
  const before = S.door.calls;
  for (const p of ['/api/door/open', '/api/gate/toggle', '/api/gate/open', '/api/gate/close']) {
    const r = await request(S.port, 'POST', p, { headers: H(TOKENS.view), body: { confirm: true } });
    assert.equal(r.status, 403, p);
    assert.deepEqual(r.json, { error: 'forbidden', need: 'control' });
  }
  assert.equal(S.door.calls, before);
  const ok = await request(S.port, 'POST', '/api/door/open', { headers: H(TOKENS.tv) });
  assert.equal(ok.status, 200);
  assert.equal(S.controller.state().door.lastResult.source, 'api:samsung-tv@127.0.0.1', 'non-admin sources name the client');
});

test('GET /api/me for each client; GET /api/info is public and secret-free', async () => {
  assert.deepEqual((await request(S.port, 'GET', '/api/me', { headers: H(TOKENS.tv) })).json, { id: 'samsung-tv', name: 'Samsung TV', kind: 'tizen', scopes: ['view', 'control'] });
  assert.deepEqual((await request(S.port, 'GET', '/api/me', { headers: H(ADMIN) })).json, { id: 'admin', name: 'Administrator', kind: 'other', scopes: ['admin'] });
  assert.equal((await request(S.port, 'GET', '/api/me', { headers: H(TOKENS.control) })).status, 403);
  const info = await request(S.port, 'GET', '/api/info');
  assert.equal(info.status, 200);
  assert.deepEqual(info.json, { service: 'domofon', name: 'Domofon Test', version: VERSION, api: 1, pairing: true });
  const text = info.body.toString();
  for (const t of [ADMIN, ...Object.values(TOKENS)]) assert.ok(!text.includes(t));
  assert.ok(!/127\.0\.0\.1|never|token|password/i.test(text));
});

test('state(): clients, pairing and host only for admin; tokens never appear', async () => {
  const adm = (await request(S.port, 'GET', '/api/state', { headers: H(ADMIN) })).json;
  assert.ok(Array.isArray(adm.clients));
  assert.ok(adm.pairing && Array.isArray(adm.pairing.pending));
  assert.deepEqual(adm.host, { test: true });
  assert.deepEqual(adm.clients.map((c) => c.id).slice(0, 5), ['admin', 'viewer', 'controller', 'ringer', 'samsung-tv']);
  const v = (await request(S.port, 'GET', '/api/state', { headers: H(TOKENS.view) })).json;
  assert.equal('clients' in v, false);
  assert.equal('pairing' in v, false);
  assert.equal('host' in v, false);
  assert.ok('displays' in v && 'tv' in v, 'displays and the legacy tv key');
  for (const body of [JSON.stringify(adm), JSON.stringify(v)]) {
    for (const t of [ADMIN, ...Object.values(TOKENS)]) assert.ok(!body.includes(t));
  }
  const viewer = adm.clients.find((c) => c.id === 'viewer');
  assert.ok(viewer.lastSeenAt > 0, 'lastSeenAt is updated on every authenticated request');
  assert.equal((await request(S.port, 'GET', '/api/clients', { headers: H(ADMIN) })).json.clients.length, adm.clients.length);
});

test('/api/config: the stream paths carry the caller\'s own token, never the admin token', async () => {
  const r = await request(S.port, 'GET', '/api/config', { headers: H(TOKENS.view) });
  assert.deepEqual(r.json.stream, { hls: `/stream/${TOKENS.view}/index.m3u8`, ts: `/stream/${TOKENS.view}/live.ts`, preferred: 'hls' });
  assert.ok(!r.body.toString().includes(ADMIN));
  assert.equal((await request(S.port, 'GET', r.json.stream.hls)).status, 200, 'that stream path works');
  const q = await request(S.port, 'GET', `/api/config?token=${TOKENS.tv}`);
  assert.equal(q.json.stream.hls, `/stream/${TOKENS.tv}/index.m3u8`);
});

test('CORS: DELETE is allowed; OPTIONS needs no token', async () => {
  const r = await request(S.port, 'OPTIONS', '/api/clients/x', { headers: { Origin: 'http://tv', 'Access-Control-Request-Method': 'DELETE' } });
  assert.equal(r.status, 204);
  assert.match(r.headers['access-control-allow-methods'], /DELETE/);
});

test('debug log paths hide stream tokens and pairing request ids', () => {
  assert.equal(redactPath(`/stream/${'q'.repeat(30)}/index.m3u8`), '/stream/***/index.m3u8');
  assert.equal(redactPath(`/api/pair/status/${'a'.repeat(32)}`), '/api/pair/status/***');
  assert.equal(redactPath('/api/state?token=abcdefgh'), '/api/state?token=***');
});

// ---------------------------------------------------------------- pairing over HTTP

test('pairing over HTTP: request, admin-only SSE event, approve, token once, works, revoke -> 401', async () => {
  const adminSse = openSse(S.port, ADMIN);
  const viewSse = openSse(S.port, TOKENS.view);
  try {
    await waitFor(() => adminSse.events.length && viewSse.events.length, { message: 'SSE connected' });
    const req = await request(S.port, 'POST', '/api/pair/request', { headers: H(null), body: { name: 'Google TV salon', kind: 'android-tv' } });
    assert.equal(req.status, 200);
    assert.deepEqual(Object.keys(req.json).sort(), ['code', 'expiresInSec', 'requestId']);
    assert.equal(req.json.expiresInSec, 300);
    const { requestId, code } = req.json;
    const st = await request(S.port, 'GET', `/api/pair/status/${requestId}`);
    assert.deepEqual(st.json, { state: 'pending' });
    assert.equal(st.headers['cache-control'], 'no-store');

    const ev = await waitFor(() => adminSse.events.find((e) => e.event === 'pair'), { message: 'admin pair event' });
    assert.deepEqual({ name: ev.data.name, kind: ev.data.kind, code: ev.data.code, state: ev.data.state }, { name: 'Google TV salon', kind: 'android-tv', code, state: 'pending' });
    const pend = (await request(S.port, 'GET', '/api/state', { headers: H(ADMIN) })).json.pairing.pending;
    assert.equal(pend.length, 1);
    assert.equal(pend[0].ip, '127.0.0.1');

    // only admin may approve
    assert.equal((await request(S.port, 'POST', '/api/pair/approve', { headers: H(TOKENS.tv), body: { code } })).status, 403);
    const ap = await request(S.port, 'POST', '/api/pair/approve', { headers: H(ADMIN), body: { code } });
    assert.equal(ap.status, 200, ap.body.toString());
    assert.equal(ap.json.ok, true);
    assert.deepEqual(ap.json.scopes, ['view', 'control']);
    assert.ok(!('token' in ap.json));
    const clientId = ap.json.clientId;

    const got = await request(S.port, 'GET', `/api/pair/status/${requestId}`);
    assert.equal(got.json.state, 'approved');
    assert.equal(got.json.clientId, clientId);
    const tok = got.json.token;
    assert.match(tok, /^[A-Za-z0-9_-]{32}$/);
    assert.equal(got.headers['cache-control'], 'no-store');
    assert.equal((await request(S.port, 'GET', `/api/pair/status/${requestId}`)).status, 404, 'token handed out exactly once');

    // the new token works with its scopes
    assert.deepEqual((await request(S.port, 'GET', '/api/me', { headers: H(tok) })).json, { id: clientId, name: 'Google TV salon', kind: 'android-tv', scopes: ['view', 'control'] });
    assert.equal((await request(S.port, 'GET', '/api/state', { headers: H(tok) })).status, 200);
    assert.equal((await request(S.port, 'POST', '/api/door/open', { headers: H(tok) })).status, 200);
    assert.equal((await request(S.port, 'POST', '/api/mosaic/start', { headers: H(tok) })).status, 403);
    assert.equal((await request(S.port, 'GET', `/stream/${tok}/seg_000001.ts`)).status, 200);
    assert.ok(!viewSse.events.some((e) => e.event === 'pair'), 'non-admin SSE never sees pair events');
    await waitFor(() => adminSse.events.some((e) => e.event === 'pair' && e.data.state === 'approved'), { message: 'approved event' });

    // clients.json: 0600, only the hash
    const file = path.join(stateDir, CLIENTS_FILE);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(tok));
    const listed = (await request(S.port, 'GET', '/api/clients', { headers: H(ADMIN) })).json.clients.find((c) => c.id === clientId);
    assert.equal(listed.source, 'paired');
    assert.ok(!JSON.stringify(listed).includes(tok));

    // an open SSE stream of the paired client is closed when it is revoked
    const tvSse = openSse(S.port, tok);
    await waitFor(() => tvSse.events.length, { message: 'paired SSE' });
    await waitFor(async () => (await request(S.port, 'GET', '/api/clients', { headers: H(ADMIN) })).json.clients.find((c) => c.id === clientId).sse === 1, { message: 'sse count' });
    const del = await request(S.port, 'DELETE', `/api/clients/${clientId}`, { headers: H(ADMIN) });
    assert.deepEqual(del.json, { ok: true, id: clientId });
    await waitFor(() => tvSse.ended, { message: 'revoked SSE closed' });
    assert.equal((await request(S.port, 'GET', '/api/state', { headers: H(tok) })).status, 401);
    assert.equal((await request(S.port, 'DELETE', `/api/clients/${clientId}`, { headers: H(ADMIN) })).status, 404);
    assert.deepEqual((await request(S.port, 'DELETE', '/api/clients/viewer', { headers: H(ADMIN) })).json, { ok: false, error: 'config-client' });
    assert.equal((await request(S.port, 'DELETE', '/api/clients/admin', { headers: H(ADMIN) })).status, 409);

    const logText = S.log.lines.join('\n');
    assert.ok(!logText.includes(tok), 'the issued token never appears in the log');
    assert.ok(!logText.includes(requestId), 'the request id never appears in the log');
    for (const t of [ADMIN, ...Object.values(TOKENS)]) assert.ok(!logText.includes(t));
  } finally {
    adminSse.close();
    viewSse.close();
  }
});

test('pairing over HTTP: reject, bad input, per-IP limit and the pending cap give the documented codes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-mc2-'));
  const s = await startServer({ stateDir: dir, pairTiming: { ipIntervalMs: 10000, maxPending: 5 } });
  t.after(async () => {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.deepEqual((await request(s.port, 'POST', '/api/pair/request', { body: '{nope' })).json, { error: 'bad-json' });
  assert.deepEqual((await request(s.port, 'POST', '/api/pair/request', { body: { name: '', kind: 'web' } })).json, { error: 'bad-name' });
  assert.deepEqual((await request(s.port, 'POST', '/api/pair/request', { body: { name: 'TV', kind: 'fridge' } })).json, { error: 'bad-kind' });
  const first = await request(s.port, 'POST', '/api/pair/request', { body: { name: 'TV', kind: 'tizen' } });
  assert.equal(first.status, 200);
  const again = await request(s.port, 'POST', '/api/pair/request', { body: { name: 'TV', kind: 'tizen' } });
  assert.equal(again.status, 429);
  assert.deepEqual(again.json, { error: 'too-fast' });
  assert.ok(Number(again.headers['retry-after']) >= 1);
  // 127.0.0.1 is shared (every Docker Desktop container and Mac process): a second request from it
  // does not cancel the first one (the Portal bridge's request survives another local requester)
  s.pairing._lastByIp.clear();
  const r = await request(s.port, 'POST', '/api/pair/request', { body: { name: 'TV', kind: 'tizen' } });
  assert.equal(r.status, 200);
  assert.deepEqual((await request(s.port, 'GET', `/api/pair/status/${first.json.requestId}`)).json, { state: 'pending' });
  assert.equal(s.pairing.pending().length, 2);
  // fill the pending list from "other IPs" (directly)...
  for (let i = 0; i < 3; i++) s.pairing.request({ name: `X${i}`, kind: 'web', ip: `203.0.113.${i + 10}` });
  assert.equal(s.pairing.pending().length, 5);
  // ...and a fifth other IP hits the cap
  const capped = s.pairing.request({ name: 'X5', kind: 'web', ip: '203.0.113.99' });
  assert.deepEqual({ ok: capped.ok, status: capped.status, error: capped.error }, { ok: false, status: 429, error: 'too-many-pending' });
  const rj = await request(s.port, 'POST', '/api/pair/reject', { headers: H(ADMIN), body: { requestId: r.json.requestId } });
  assert.deepEqual(rj.json, { ok: true });
  assert.deepEqual((await request(s.port, 'GET', `/api/pair/status/${r.json.requestId}`)).json, { state: 'rejected' });
  assert.deepEqual((await request(s.port, 'POST', '/api/pair/approve', { headers: H(ADMIN), body: { requestId: r.json.requestId } })).json, {
    ok: false,
    error: 'not-pending',
    state: 'rejected',
  });
  // with r rejected the queue has a free slot again only for others; over HTTP the cap is the 5 others + 1
  s.pairing.request({ name: 'X5', kind: 'web', ip: '203.0.113.99' });
  s.pairing._lastByIp.clear();
  const full = await request(s.port, 'POST', '/api/pair/request', { body: { name: 'TV2', kind: 'tizen' } });
  assert.equal(full.status, 429);
  assert.deepEqual(full.json, { error: 'too-many-pending' });
  assert.equal((await request(s.port, 'POST', '/api/pair/approve', { headers: H(ADMIN), body: { code: s.pairing.pending()[0].code, scopes: ['nope'] } })).status, 400);
  assert.equal((await request(s.port, 'POST', '/api/pair/approve', { headers: H(ADMIN), body: '' })).status, 400);
  assert.equal((await request(s.port, 'GET', '/api/pair/status/nothex')).status, 404);
});

test('paired clients survive a restart (clients.json) and stay revocable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-mc3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = await startServer({ stateDir: dir });
  const req = await request(a.port, 'POST', '/api/pair/request', { body: { name: 'Pokój', kind: 'android-tv' } });
  await request(a.port, 'POST', '/api/pair/approve', { headers: H(ADMIN), body: { requestId: req.json.requestId, scopes: ['view'] } });
  const tok = (await request(a.port, 'GET', `/api/pair/status/${req.json.requestId}`)).json.token;
  assert.equal((await request(a.port, 'GET', '/api/state', { headers: H(tok) })).status, 200);
  await a.close();

  const b = await startServer({ stateDir: dir });
  t.after(() => b.close());
  const me = await request(b.port, 'GET', '/api/me', { headers: H(tok) });
  assert.equal(me.status, 200, 'the token works after a restart');
  assert.deepEqual(me.json.scopes, ['view']);
  assert.equal((await request(b.port, 'POST', '/api/door/open', { headers: H(tok) })).status, 403);
  const id = me.json.id;
  assert.equal((await request(b.port, 'DELETE', `/api/clients/${id}`, { headers: H(ADMIN) })).status, 200);
  assert.equal((await request(b.port, 'GET', '/api/me', { headers: H(tok) })).status, 401);
  assert.ok(!b.log.lines.join('\n').includes(tok));
});

test('createHttpServer without clients/pairing still works (in-memory registry)', async (t) => {
  const cfg = makeCfg();
  const bus = createBus();
  const controller = new Controller({ cfg, bus, displays: [] });
  const server = createHttpServer({ cfg, controller, pipeline: new FakePipeline(os.tmpdir()), bus });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  const port = server.address().port;
  assert.equal((await request(port, 'GET', '/api/me', { headers: H(TOKENS.view) })).json.id, 'viewer');
  const req = await request(port, 'POST', '/api/pair/request', { body: { name: 'TV', kind: 'tizen' } });
  assert.equal(req.status, 200);
  assert.equal((await request(port, 'POST', '/api/pair/approve', { headers: H(ADMIN), body: { code: req.json.code } })).status, 200);
});
