// Admin API of DESIGN.md §13.2 over HTTP (createHttpServer with ConfigAdmin, LogRing and a fake
// restart hook): 401/403 by scope for every new route, GET/PUT /api/admin/config, POST
// /api/admin/restart, GET /api/admin/logs, X-Domofon-Actor (admin clients only, sanitized) in action
// sources and log lines, and the Host allowlist (host.docker.internal, server.allowedHosts).
// Everything binds 127.0.0.1; config files live in temp dirs.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createHttpServer, sanitizeActor, ACTOR_MAX } from '../src/http/server.js';
import { Controller } from '../src/core/controller.js';
import { ClientRegistry } from '../src/core/clients.js';
import { PairingManager } from '../src/core/pairing.js';
import { ConfigAdmin } from '../src/core/config-admin.js';
import { loadConfig } from '../src/config.js';
import { createBus } from '../src/events.js';
import { memoryLogger, LogRing } from '../src/log.js';

const ADMIN = 'adm-admin-token-0123456789abcdefghij';
const TOKENS = {
  view: 'adm-view-token-0123456789abcdefghijk',
  control: 'adm-ctrl-token-0123456789abcdefghijk',
  ring: 'adm-ring-token-0123456789abcdefghijk',
  portal: 'adm-portal-token-0123456789abcdefghi',
};
const HIK_PW = 'Adm-Hik-Pass-4242';
const BIDI = String.fromCodePoint(0x202e);
const ZW = String.fromCodePoint(0x200b);

class FakePipeline extends EventEmitter {
  constructor() {
    super();
    this.hlsDir = os.tmpdir();
    this.running = false;
    this.calls = [];
  }
  async start(r) {
    this.calls.push(['start', r]);
    this.running = true;
  }
  async stop(r) {
    this.calls.push(['stop', r]);
    this.running = false;
  }
  touch() {}
  isRunning() {
    return this.running;
  }
  state() {
    return { running: this.running, cameras: [] };
  }
}

function writeConfig(dir) {
  const file = path.join(dir, 'config.json');
  const raw = {
    server: { token: ADMIN, port: 0, bind: '127.0.0.1', publicUrl: 'http://127.0.0.1:18099', allowedHosts: ['Domofon.LAN'] },
    cameras: [{ id: 'furtka', url: 'lavfi:color=c=red' }, { id: 'brama', url: '' }, { id: 'drzwi', url: '' }],
    mosaic: { hlsDir: path.join(dir, 'hls') },
    hikvision: { host: '127.0.0.1', port: 1, username: 'admin', password: HIK_PW },
    door: { type: 'http', http: { url: 'http://127.0.0.1:1/never' } },
    gate: { type: 'http', http: { toggle: { url: 'http://127.0.0.1:1/never' } } },
    ring: { cooldownSec: 0, sources: [{ type: 'webhook' }] },
    clients: [
      { id: 'viewer', kind: 'web', token: TOKENS.view, scopes: ['view'] },
      { id: 'controller', kind: 'automation', token: TOKENS.control, scopes: ['control'] },
      { id: 'ringer', kind: 'automation', token: TOKENS.ring, scopes: ['ring'] },
      { id: 'portal', name: 'Portal Usług', kind: 'web', token: TOKENS.portal, scopes: ['admin'] },
    ],
    discovery: { mdns: false },
  };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2), { mode: 0o600 });
  return file;
}

function request(port, method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}
// header values travel as bytes: UTF-8 text is sent as its bytes (Node shows them as latin1)
const hv = (text) => Buffer.from(text, 'utf8').toString('latin1');
const H = (tok, extra = {}) => ({ ...(tok ? { 'X-Domofon-Token': tok } : {}), 'Content-Type': 'application/json', ...extra });

let S;
before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-adm-'));
  const file = writeConfig(dir);
  const { cfg } = loadConfig(file);
  const log = memoryLogger('info');
  const ring = new LogRing(2000);
  log.addTap((e) => ring.push(e));
  const bus = createBus();
  const pipeline = new FakePipeline();
  const door = { calls: [], open: async () => ({ ok: true, ms: 1 }), state: () => ({ type: 'http', error: null }) };
  const gate = { toggle: async () => ({ ok: true }), open: async () => ({ ok: true }), close: async () => ({ ok: true }), getState: async () => 'unknown', state: () => ({ type: 'http' }) };
  const controller = new Controller({ cfg, log: log.child('sterownik'), bus, pipeline, door, gate, displays: [], ringSources: [], timing: { minIntervalMs: 0 } });
  const clients = new ClientRegistry({ cfg, log });
  const pairing = new PairingManager({ clients, bus, log, timing: { ipIntervalMs: 0 } });
  const restarts = [];
  const configAdmin = new ConfigAdmin({ file, cfg, log: log.child('konfiguracja') });
  const server = createHttpServer({
    cfg,
    controller,
    pipeline,
    log: log.child('http'),
    bus,
    clients,
    pairing,
    admin: { config: configAdmin, restart: (x) => restarts.push(x), logs: ring },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  S = { dir, file, cfg, log, ring, bus, controller, pipeline, server, port: server.address().port, restarts, clients, pairing };
});
after(async () => {
  S.server.closeAllConnections();
  await new Promise((r) => S.server.close(r));
  S.pairing.stop();
  S.clients.close();
  await S.controller.stop();
  fs.rmSync(S.dir, { recursive: true, force: true });
});

const NEW_ROUTES = [
  ['GET', '/api/admin/config'],
  ['PUT', '/api/admin/config'],
  ['POST', '/api/admin/restart'],
  ['GET', '/api/admin/logs'],
];

test('every new admin route: 401 without a token, 403 for view/control/ring, the query token is refused for PUT', async () => {
  for (const [m, p] of NEW_ROUTES) {
    const body = m === 'GET' ? undefined : { patch: {}, dryRun: true };
    const r0 = await request(S.port, m, p, { headers: H(null), body });
    assert.equal(r0.status, 401, `${m} ${p}`);
    assert.deepEqual(r0.json, { error: 'unauthorized' });
    for (const tok of [TOKENS.view, TOKENS.control, TOKENS.ring]) {
      const r = await request(S.port, m, p, { headers: H(tok), body });
      assert.equal(r.status, 403, `${m} ${p}`);
      assert.deepEqual(r.json, { error: 'forbidden', need: 'admin' });
    }
  }
  const q = await request(S.port, 'PUT', `/api/admin/config?token=${ADMIN}`, { headers: H(null), body: { patch: {} } });
  assert.equal(q.status, 401, 'a state-changing request needs the header');
  assert.equal(S.restarts.length, 0, 'nothing restarted by the scope checks');
});

test('GET /api/admin/config: revision, source, updatedAt, config and secrets; no secret anywhere', async () => {
  for (const tok of [ADMIN, TOKENS.portal]) {
    const r = await request(S.port, 'GET', '/api/admin/config', { headers: H(tok) });
    assert.equal(r.status, 200);
    for (const k of ['revision', 'source', 'updatedAt', 'config', 'secrets']) assert.ok(k in r.json, k);
    assert.match(r.json.revision, /^[0-9a-f]{16}$/);
    assert.equal(r.json.secrets['hikvision.password'], true);
    assert.equal(r.json.secrets['cameras.brama.url'], false);
    for (const s of [ADMIN, HIK_PW, ...Object.values(TOKENS), 'lavfi:color']) assert.ok(!r.text.includes(s), 'secret in GET');
    assert.deepEqual(r.json.config.server.allowedHosts, ['domofon.lan']);
    assert.equal(r.headers['cache-control'], 'no-store');
  }
});

test('PUT /api/admin/config: 400, 409, 422, dryRun, unchanged, then a write that schedules the restart', async () => {
  const bad = await request(S.port, 'PUT', '/api/admin/config', { headers: H(ADMIN), body: 'not json' });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, { error: 'bad-json' });
  const arr = await request(S.port, 'PUT', '/api/admin/config', { headers: H(ADMIN), body: [] });
  assert.equal(arr.status, 400);
  const fk = await request(S.port, 'PUT', '/api/admin/config', { headers: H(ADMIN), body: { patch: { server: { token: 'x'.repeat(40) } } } });
  assert.deepEqual([fk.status, fk.json], [400, { error: 'forbidden-key', key: 'server.token' }]);
  const rev = (await request(S.port, 'GET', '/api/admin/config', { headers: H(ADMIN) })).json.revision;
  const c409 = await request(S.port, 'PUT', '/api/admin/config', { headers: H(ADMIN), body: { patch: { ui: { autoCloseSec: 12 } }, baseRevision: 'ffffffffffffffff' } });
  assert.deepEqual([c409.status, c409.json], [409, { error: 'conflict', revision: rev }]);
  const inv = await request(S.port, 'PUT', '/api/admin/config', { headers: H(ADMIN), body: { patch: { mosaic: { fps: 0 } } } });
  assert.equal(inv.status, 422);
  assert.equal(inv.json.error, 'invalid-config');
  assert.ok(inv.json.problems.every((p) => typeof p === 'string'));
  const dry = await request(S.port, 'PUT', '/api/admin/config', { headers: H(TOKENS.portal), body: { patch: { ui: { autoCloseSec: 77 } }, dryRun: true, source: 'portal' } });
  assert.equal(dry.status, 200);
  assert.equal(dry.json.ok, true);
  assert.equal(dry.json.changed, true);
  const same = await request(S.port, 'PUT', '/api/admin/config', { headers: H(TOKENS.portal), body: { patch: { ui: { autoCloseSec: 180 }, hikvision: { password: { $keep: true } } }, source: 'portal' } });
  assert.deepEqual(same.json, { ok: true, revision: rev, unchanged: true });
  assert.equal(S.restarts.length, 0, 'nothing restarts without a change');

  const w = await request(S.port, 'PUT', '/api/admin/config', {
    headers: H(TOKENS.portal, { 'X-Domofon-Actor': 'portal:jan' }),
    body: { patch: { ui: { autoCloseSec: 77 } }, source: 'portal', baseRevision: rev },
  });
  assert.equal(w.status, 200);
  assert.equal(w.json.ok, true);
  assert.equal(w.json.restarting, true);
  assert.equal(w.json.revision, dry.json.revision);
  assert.deepEqual(S.restarts, [{ source: 'portal', by: 'api:portal(portal:jan)@127.0.0.1', reason: 'config' }]);
  const disk = JSON.parse(fs.readFileSync(S.file, 'utf8'));
  assert.equal(disk.ui.autoCloseSec, 77);
  assert.equal(disk._meta.source, 'portal');
  assert.equal(fs.statSync(S.file).mode & 0o777, 0o600);
  const g = (await request(S.port, 'GET', '/api/admin/config', { headers: H(ADMIN) })).json;
  assert.equal(g.revision, w.json.revision);
  assert.equal(g.source, 'portal');
  assert.equal(g.restartPending, true);
  // the running process still answers with its own (loaded) config
  assert.equal((await request(S.port, 'GET', '/api/config', { headers: H(ADMIN) })).json.ui.autoCloseSec, 180);
  S.restarts.length = 0;
});

test('POST /api/admin/restart: 202 {ok:true} and the hook gets the requester (with the actor for admins)', async () => {
  const r = await request(S.port, 'POST', '/api/admin/restart', { headers: H(ADMIN), body: {} });
  assert.equal(r.status, 202);
  assert.deepEqual(r.json, { ok: true });
  const r2 = await request(S.port, 'POST', '/api/admin/restart', { headers: H(ADMIN, { 'X-Domofon-Actor': hv(`Jan${BIDI} Kowalski`) }) });
  assert.equal(r2.status, 202);
  assert.deepEqual(S.restarts, [
    { source: 'api:127.0.0.1', by: 'api:127.0.0.1', reason: 'api' },
    { source: 'api:admin(Jan Kowalski)@127.0.0.1', by: 'api:admin(Jan Kowalski)@127.0.0.1', reason: 'api' },
  ]);
  S.restarts.length = 0;
});

test('X-Domofon-Actor: admin clients only, sanitized, in door/gate sources (state, SSE, log) and ring/mosaic log lines', async () => {
  const actions = [];
  const onAction = (ev) => actions.push(ev);
  S.bus.on('action', onAction);
  try {
    // control characters other than TAB never get through Node's HTTP parser; bidi/zero-width ones do
    const nasty = `portal:${BIDI}evil${ZW}\t name ${'x'.repeat(100)}`;
    const r = await request(S.port, 'POST', '/api/door/open', { headers: H(TOKENS.portal, { 'X-Domofon-Actor': hv(nasty) }) });
    assert.equal(r.status, 200);
    const src = actions.at(-1).source;
    assert.match(src, /^api:portal\(portal:evil name x+\)@127\.0\.0\.1$/);
    const actor = /\((.*)\)/.exec(src)[1];
    assert.equal([...actor].length, ACTOR_MAX);
    assert.ok(!/[\u0000-\u001f\u200b\u202e]/.test(src));
    const st = (await request(S.port, 'GET', '/api/state', { headers: H(ADMIN) })).json;
    assert.equal(st.door.lastResult.source, src);
    assert.ok(S.log.lines.some((l) => l.includes(`door open OK`) && l.includes(src)));

    // a non-admin client's header is ignored; the built-in admin without the header keeps api:<ip>
    await request(S.port, 'POST', '/api/gate/toggle', { headers: H(TOKENS.control, { 'X-Domofon-Actor': 'someone' }) });
    assert.equal(actions.at(-1).source, 'api:controller@127.0.0.1');
    await request(S.port, 'POST', '/api/gate/toggle', { headers: H(ADMIN) });
    assert.equal(actions.at(-1).source, 'api:127.0.0.1');
    await request(S.port, 'POST', '/api/gate/toggle', { headers: H(ADMIN, { 'X-Domofon-Actor': hv(`  ${ZW}  `) }) });
    assert.equal(actions.at(-1).source, 'api:127.0.0.1', 'an empty actor after cleaning is no actor');
    // UTF-8 in the header is decoded
    await request(S.port, 'POST', '/api/door/open', { headers: H(ADMIN, { 'X-Domofon-Actor': hv('Zażółć') }) });
    assert.equal(actions.at(-1).source, 'api:admin(Zażółć)@127.0.0.1');

    await request(S.port, 'POST', '/api/ring', { headers: H(TOKENS.portal, { 'X-Domofon-Actor': 'portal:anna' }) });
    await request(S.port, 'POST', '/api/mosaic/start', { headers: H(TOKENS.portal, { 'X-Domofon-Actor': 'portal:anna' }) });
    await request(S.port, 'POST', '/api/mosaic/stop', { headers: H(TOKENS.portal, { 'X-Domofon-Actor': 'portal:anna' }) });
    const joined = S.log.lines.join('\n');
    assert.match(joined, /dzwonek przez API na żądanie api:portal\(portal:anna\)@127\.0\.0\.1/);
    assert.match(joined, /mozaika: start na żądanie api:portal\(portal:anna\)@127\.0\.0\.1/);
    assert.match(joined, /mozaika: stop na żądanie api:portal\(portal:anna\)@127\.0\.0\.1/);
    assert.deepEqual(S.pipeline.calls.slice(-2), [['start', 'api'], ['stop', 'api']], 'the pipeline reason stays "api"');
    const st2 = (await request(S.port, 'GET', '/api/state', { headers: H(ADMIN) })).json;
    assert.equal(st2.ring.lastSource, 'webhook', 'the ring source type is unchanged');
  } finally {
    S.bus.off('action', onAction);
  }
  assert.equal(sanitizeActor(undefined), null);
  assert.equal(sanitizeActor(['a', 'b']), 'a, b');
  assert.equal(sanitizeActor(`a${String.fromCharCode(7)}b${String.fromCharCode(0x2028)}c${String.fromCharCode(0xfeff)}d`), 'ab cd');
  assert.equal(sanitizeActor(`${String.fromCodePoint(0x1f600)}`.repeat(70)).length, ACTOR_MAX * 2, '64 code points, not UTF-16 units');
});

test('GET /api/admin/logs: lines from the shared tap, after/limit, gap, 400 on bad parameters, no secrets', async () => {
  const all = (await request(S.port, 'GET', '/api/admin/logs?limit=1000', { headers: H(ADMIN) })).json;
  assert.ok(all.lines.length > 5);
  assert.deepEqual(Object.keys(all.lines[0]).sort(), ['at', 'level', 'msg', 'name', 'seq']);
  assert.equal(all.last, all.lines.at(-1).seq);
  assert.ok(all.lines.some((l) => l.name === 'http' && /na żądanie/.test(l.msg)));
  assert.ok(all.lines.some((l) => l.name === 'konfiguracja' && /Konfiguracja zapisana/.test(l.msg)));
  for (const s of [ADMIN, HIK_PW, ...Object.values(TOKENS)]) assert.ok(!JSON.stringify(all).includes(s));
  const mid = all.lines[2].seq;
  const page = (await request(S.port, 'GET', `/api/admin/logs?after=${mid}&limit=2`, { headers: H(ADMIN) })).json;
  assert.deepEqual(page.lines.map((l) => l.seq), [mid + 1, mid + 2]);
  assert.equal(page.last, mid + 2);
  assert.equal(page.more, true);
  assert.equal(page.gap, false);
  const big = await request(S.port, 'GET', '/api/admin/logs?limit=5000', { headers: H(ADMIN) });
  assert.equal(big.status, 200, 'limit above 1000 is capped, not refused');
  for (const q of ['after=-1', 'after=abc', 'limit=0', 'limit=x', 'after=1.5']) {
    const r = await request(S.port, 'GET', `/api/admin/logs?${q}`, { headers: H(ADMIN) });
    assert.equal(r.status, 400, q);
    assert.deepEqual(r.json, { error: 'bad-request' });
  }
  const reset = (await request(S.port, 'GET', `/api/admin/logs?after=${all.last + 1000}`, { headers: H(ADMIN) })).json;
  assert.equal(reset.gap, true);
  assert.equal(reset.reset, true);
  assert.match(reset.boot, /^[0-9a-f]{8}$/);
});

test('Host allowlist: host.docker.internal and server.allowedHosts pass the origin check, foreign hosts do not', async () => {
  const p = S.port;
  for (const host of [`host.docker.internal:${p}`, `domofon.lan:${p}`, `DOMOFON.lan:${p}`]) {
    const r = await request(p, 'GET', '/api/info', { headers: { Host: host, Origin: `http://${host}` } });
    assert.equal(r.status, 200, host);
  }
  const pr = await request(p, 'POST', '/api/pair/request', { headers: { Host: `host.docker.internal:${p}`, Origin: `http://host.docker.internal:${p}`, 'Content-Type': 'application/json' }, body: { name: 'Portal Usług', kind: 'web' } });
  assert.equal(pr.status, 200);
  // the bridge as a server-side client: no Origin, Host localhost
  const br = await request(p, 'GET', `/api/pair/status/${pr.json.requestId}`, { headers: { Host: 'localhost' } });
  assert.equal(br.status, 200);
  assert.equal(br.json.state, 'pending');
  S.pairing.reject({ requestId: pr.json.requestId });
  for (const host of [`evil.example:${p}`, `host.docker.internal.evil.example:${p}`, `lan:${p}`]) {
    const r = await request(p, 'GET', '/api/info', { headers: { Host: host, Origin: `http://${host}` } });
    assert.equal(r.status, 403, host);
    assert.deepEqual(r.json, { error: 'forbidden-origin' });
  }
});

test('without admin hooks: config and restart answer 503, logs are empty (createHttpServer embedders)', async (t) => {
  const { cfg } = loadConfig(S.file);
  const controller = new Controller({ cfg, bus: createBus(), pipeline: new FakePipeline(), displays: [] });
  const server = createHttpServer({ cfg, controller, pipeline: new FakePipeline() });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await controller.stop();
  });
  const port = server.address().port;
  assert.deepEqual((await request(port, 'GET', '/api/admin/config', { headers: H(ADMIN) })).json, { error: 'not-available' });
  assert.equal((await request(port, 'GET', '/api/admin/config', { headers: H(ADMIN) })).status, 503);
  assert.equal((await request(port, 'PUT', '/api/admin/config', { headers: H(ADMIN), body: { patch: {} } })).status, 503);
  assert.equal((await request(port, 'POST', '/api/admin/restart', { headers: H(ADMIN) })).status, 503);
  assert.deepEqual((await request(port, 'GET', '/api/admin/logs', { headers: H(ADMIN) })).json, { lines: [], last: 0, gap: false, more: false });
});
