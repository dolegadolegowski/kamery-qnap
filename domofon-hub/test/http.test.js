import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHttpServer } from '../src/http/server.js';
import { Controller } from '../src/core/controller.js';
import { normalizeConfig, VERSION } from '../src/config.js';
import { createBus } from '../src/events.js';
import { TsFanout, isPatStart, TS_PACKET } from '../src/mosaic/ts-fanout.js';

const TOKEN = 'http-test-token-abcdefghijklmnop';
const WRONG_SAME_LEN = 'x'.repeat(TOKEN.length);

// ---------------------------------------------------------------- fakes

class FakePipeline extends EventEmitter {
  constructor(hlsDir) {
    super();
    this.hlsDir = hlsDir;
    this.running = false;
    this.calls = [];
    this.touches = 0;
    this.playlistReady = true;
    this.frameReady = true;
    this.fanout = new TsFanout();
  }
  start(reason) {
    this.calls.push(['start', reason]);
    this.running = true;
    return Promise.resolve();
  }
  stop(reason) {
    this.calls.push(['stop', reason]);
    this.running = false;
    this.fanout.closeAll();
    return Promise.resolve();
  }
  touch() {
    this.touches++;
  }
  isRunning() {
    return this.running;
  }
  async waitForPlaylist(min, timeoutMs) {
    this.calls.push(['waitForPlaylist', min]);
    if (this.playlistReady) return true;
    await new Promise((r) => setTimeout(r, timeoutMs));
    return false;
  }
  async waitForFrame(timeoutMs) {
    if (this.frameReady) return true;
    await new Promise((r) => setTimeout(r, timeoutMs));
    return false;
  }
  async snapshotJpeg() {
    return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]);
  }
  addTsClient(res) {
    return this.fanout.addClient(res);
  }
  state() {
    return {
      running: this.running,
      mode: 'on-demand',
      startedAt: null,
      reason: null,
      lastAccessAgoMs: 0,
      encoder: 'libx264',
      width: 1920,
      height: 1080,
      fps: 15,
      tsClients: this.fanout.clientCount(),
      error: null,
      cameras: [],
    };
  }
}

function makeDoor() {
  return {
    impl: async () => ({ ok: true }),
    calls: 0,
    open() {
      this.calls++;
      return this.impl();
    },
    state: () => ({ type: 'hikvision', error: null }),
  };
}

function makeGate() {
  return {
    calls: [],
    async toggle() {
      this.calls.push('toggle');
      return { ok: true };
    },
    async open() {
      this.calls.push('open');
      return { ok: true, state: 'opening' };
    },
    async close() {
      this.calls.push('close');
      return { ok: true };
    },
    async getState() {
      return 'closed';
    },
    describe: () => ['Brama'],
    state: () => ({ type: 'homebridge-ui', accessory: 'Brama', resolved: true, error: null }),
  };
}

function makeCfg(over = {}) {
  return normalizeConfig({
    server: { token: TOKEN, port: 0, bind: '127.0.0.1' },
    cameras: [{ url: '' }, { url: '' }, { url: '' }],
    hikvision: { host: '127.0.0.1', port: 1, username: 'admin', password: 'HikvisionPw#1' },
    door: { type: 'hikvision' },
    gate: { type: 'homebridge-ui', homebridgeUi: { url: 'http://127.0.0.1:1', username: 'admin', password: 'HomebridgePw#2' } },
    ring: { cooldownSec: 25, sources: [{ type: 'webhook' }] },
    tv: { host: null },
    ...over,
  });
}

async function startServer({ cfg = makeCfg(), door = makeDoor(), gate = makeGate(), timing = {}, ctrlTiming = {} } = {}) {
  const hlsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-http-'));
  fs.writeFileSync(path.join(hlsDir, 'index.m3u8'), '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1.0,\nseg_000001.ts\n#EXTINF:1.0,\nseg_000002.ts\n');
  fs.writeFileSync(path.join(hlsDir, 'seg_000001.ts'), Buffer.alloc(TS_PACKET * 2, 0x47));
  fs.writeFileSync(path.join(hlsDir, 'seg_000001.ts.tmp'), 'partial');
  fs.writeFileSync(path.join(path.dirname(hlsDir), `secret-${path.basename(hlsDir)}.json`), '{"secret":true}');
  const bus = createBus();
  const pipeline = new FakePipeline(hlsDir);
  const controller = new Controller({
    cfg,
    bus,
    pipeline,
    door: cfg.door.type === 'none' ? null : door,
    gate: cfg.gate.type === 'none' ? null : gate,
    tv: null,
    ringSources: [],
    notify: null,
    timing: { minIntervalMs: 3000, ...ctrlTiming },
  });
  const server = createHttpServer({ cfg, controller, pipeline, timing: { playlistWaitMs: 150, frameWaitMs: 150, pingMs: 15000, sseThrottleMs: 50, ...timing } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    cfg,
    bus,
    pipeline,
    controller,
    server,
    door,
    gate,
    port,
    hlsDir,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await controller.stop();
      fs.rmSync(hlsDir, { recursive: true, force: true });
      fs.rmSync(path.join(path.dirname(hlsDir), `secret-${path.basename(hlsDir)}.json`), { force: true });
    },
  };
}

/** Raw request (no URL normalisation, so traversal attempts reach the server as typed). */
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
    if (body !== undefined) req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    req.end();
  });
}

const auth = { 'X-Domofon-Token': TOKEN };
const json = { ...auth, 'Content-Type': 'application/json' };

/** Minimal SSE reader: resolves events as they arrive. */
function openSse(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: rawPath, agent: false }, (res) => {
      const events = [];
      const waiters = [];
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = { event: 'message', data: '', comment: null };
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) ev.comment = line.slice(1).trim();
            else if (line.startsWith('event: ')) ev.event = line.slice(7);
            else if (line.startsWith('data: ')) ev.data += line.slice(6);
            else if (line.startsWith('retry: ')) ev.event = 'retry';
          }
          events.push(ev);
          for (const w of [...waiters]) w();
        }
      });
      res.on('error', () => {});
      resolve({
        res,
        events,
        async next(pred, timeoutMs = 2000) {
          const end = Date.now() + timeoutMs;
          for (;;) {
            const i = events.findIndex(pred);
            if (i >= 0) return events.splice(i, 1)[0];
            if (Date.now() > end) throw new Error(`SSE timeout; got ${JSON.stringify(events.map((e) => e.event))}`);
            await new Promise((r) => {
              const t = setTimeout(r, 20);
              waiters.push(() => {
                clearTimeout(t);
                r();
              });
            });
            waiters.length = 0;
          }
        },
        close() {
          req.destroy();
        },
      });
    });
    req.on('error', reject);
  });
}

let S;
before(async () => {
  S = await startServer();
});
after(async () => {
  await S.close();
});

// ---------------------------------------------------------------- auth / CORS

test('healthz is public and CORS headers are on every response', async () => {
  const r = await request(S.port, 'GET', '/healthz');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, version: VERSION });
  assert.equal(r.headers['access-control-allow-origin'], '*');
  assert.equal(r.headers['access-control-allow-headers'], 'X-Domofon-Token, Content-Type');
  assert.equal(r.headers['access-control-allow-methods'], 'GET, POST, DELETE, OPTIONS');
  const denied = await request(S.port, 'GET', '/api/state');
  assert.equal(denied.headers['access-control-allow-origin'], '*');
});

test('OPTIONS gets 204 without auth', async () => {
  const r = await request(S.port, 'OPTIONS', '/api/door/open', { headers: { Origin: 'http://tv', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(r.status, 204);
  assert.equal(r.headers['access-control-allow-origin'], '*');
  assert.equal(r.headers['access-control-allow-methods'], 'GET, POST, DELETE, OPTIONS');
  assert.equal(S.door.calls, 0);
});

test('missing or wrong token gets 401 {error:"unauthorized"}', async () => {
  const cases = [
    ['GET', '/api/state', {}],
    ['GET', '/', {}],
    ['GET', '/api/events', {}],
    ['POST', '/api/door/open', {}],
    ['POST', '/api/ring', {}],
    ['GET', '/api/snapshot.jpg', {}],
    ['GET', `/api/state?token=${WRONG_SAME_LEN}`, {}],
    ['GET', '/api/state?token=short', {}],
    ['GET', '/api/state', { 'X-Domofon-Token': WRONG_SAME_LEN }],
    ['GET', `/stream/${WRONG_SAME_LEN}/index.m3u8`, {}],
    ['GET', '/stream/short/live.ts', {}],
    ['GET', `/stream/${WRONG_SAME_LEN}/seg_000001.ts`, {}],
  ];
  for (const [m, p, h] of cases) {
    const r = await request(S.port, m, p, { headers: h });
    assert.equal(r.status, 401, `${m} ${p}`);
    assert.deepEqual(r.json, { error: 'unauthorized' });
  }
  assert.equal(S.door.calls, 0);
  assert.equal(S.controller.state().ring.lastRingAt, null);
  assert.equal(S.pipeline.calls.filter((c) => c[0] === 'start').length, 0, 'unauthorized requests never start the pipeline');
});

test('token accepted from header, query and stream path', async () => {
  assert.equal((await request(S.port, 'GET', '/api/state', { headers: auth })).status, 200);
  assert.equal((await request(S.port, 'GET', `/api/state?token=${TOKEN}`)).status, 200);
  assert.equal((await request(S.port, 'GET', `/stream/${TOKEN}/seg_000001.ts`)).status, 200);
});

test('unknown path 404, wrong method 405', async () => {
  const r = await request(S.port, 'GET', '/api/nope', { headers: auth });
  assert.equal(r.status, 404);
  assert.deepEqual(r.json, { error: 'not-found' });
  const m = await request(S.port, 'GET', '/api/door/open', { headers: auth });
  assert.equal(m.status, 405);
  assert.equal(m.json.error, 'method-not-allowed');
  // the path token counts only for GET/HEAD: a POST needs the header (then the method is wrong)
  assert.equal((await request(S.port, 'POST', `/stream/${TOKEN}/index.m3u8`)).status, 401);
  assert.equal((await request(S.port, 'POST', `/stream/${TOKEN}/index.m3u8`, { headers: auth })).status, 405);
});

test('query and path tokens are refused on POST/DELETE (cross-site form POST cannot open the door)', async () => {
  const before = S.controller.state().door.lastResult;
  const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const r = await request(S.port, 'POST', `/api/door/open?token=${TOKEN}`, { headers: form, body: 'a=1' });
  assert.equal(r.status, 401);
  assert.deepEqual(r.json, { error: 'unauthorized' });
  assert.equal((await request(S.port, 'POST', `/api/gate/toggle?token=${TOKEN}`, { body: {} })).status, 401);
  assert.equal((await request(S.port, 'POST', `/api/ring?token=${TOKEN}`, { body: {} })).status, 401);
  assert.equal((await request(S.port, 'DELETE', `/api/clients/x?token=${TOKEN}`)).status, 401);
  assert.deepEqual(S.controller.state().door.lastResult, before, 'the door was never commanded');
  // GET keeps the query token (EventSource, <img>, the status page)
  assert.equal((await request(S.port, 'GET', `/api/me?token=${TOKEN}`)).status, 200);
});

// ---------------------------------------------------------------- state / config / page

test('GET /api/state returns controller.state()', async () => {
  const r = await request(S.port, 'GET', '/api/state', { headers: auth });
  assert.equal(r.status, 200);
  assert.equal(r.json.version, VERSION);
  assert.equal(r.json.door.label, 'Otwórz furtkę');
  assert.ok('mosaic' in r.json && 'gate' in r.json && 'ring' in r.json && 'tv' in r.json);
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
});

test('GET /api/config: public config plus stream paths, no secrets', async () => {
  const r = await request(S.port, 'GET', '/api/config', { headers: auth });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.stream, { hls: `/stream/${TOKEN}/index.m3u8`, ts: `/stream/${TOKEN}/live.ts`, preferred: 'hls' });
  const text = r.body.toString();
  assert.ok(!text.includes('HikvisionPw#1'));
  assert.ok(!text.includes('HomebridgePw#2'));
  assert.equal(r.json.gate.confirm, true);
  assert.equal(r.json.title, 'Domofon');
});

test('GET / serves the Polish status page without embedding the token', async () => {
  const r = await request(S.port, 'GET', `/?token=${TOKEN}`);
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /^text\/html/);
  const html = r.body.toString();
  assert.ok(html.includes('lang="pl"'));
  assert.ok(html.includes('Otwórz furtkę'));
  assert.ok(html.includes('Test dzwonka'));
  assert.ok(html.includes('Uruchom mozaikę'));
  assert.ok(html.includes('/api/snapshot.jpg'));
  assert.ok(html.includes('2000'));
  assert.ok(!html.includes(TOKEN));
  assert.ok(r.headers['content-security-policy']);
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
});

// ---------------------------------------------------------------- door / gate / ring

test('POST /api/door/open: 200, then 429, 409 while busy, 502 on device error', async () => {
  const s = await startServer();
  try {
    const ok = await request(s.port, 'POST', '/api/door/open', { headers: json, body: {} });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.equal(typeof ok.json.ms, 'number');
    assert.equal(s.door.calls, 1);
    assert.match(s.controller.state().door.lastResult.source, /^api:127\.0\.0\.1$/);

    const fast = await request(s.port, 'POST', '/api/door/open', { headers: auth });
    assert.equal(fast.status, 429);
    assert.deepEqual(fast.json, { ok: false, error: 'too-fast', code: 'TOO_FAST' });
    assert.ok(Number(fast.headers['retry-after']) >= 1);
  } finally {
    await s.close();
  }
  const b = await startServer({ ctrlTiming: { minIntervalMs: 0 } });
  try {
    let release;
    b.door.impl = () =>
      new Promise((r) => {
        release = r;
      });
    const pending = request(b.port, 'POST', '/api/door/open', { headers: auth });
    await new Promise((r) => setTimeout(r, 50));
    const busy = await request(b.port, 'POST', '/api/door/open', { headers: auth });
    assert.equal(busy.status, 409);
    assert.deepEqual(busy.json, { ok: false, error: 'busy', code: 'BUSY' });
    release({ ok: true });
    assert.equal((await pending).status, 200);

    b.door.impl = async () => {
      const e = new Error('Urządzenie odrzuciło polecenie');
      e.code = 'DEVICE';
      throw e;
    };
    const bad = await request(b.port, 'POST', '/api/door/open', { headers: auth });
    assert.equal(bad.status, 502);
    assert.equal(bad.json.ok, false);
    assert.equal(bad.json.error, 'Urządzenie odrzuciło polecenie');
  } finally {
    await b.close();
  }
});

test('door and gate of type none give 404', async () => {
  const s = await startServer({ cfg: makeCfg({ door: { type: 'none' }, gate: { type: 'none' } }) });
  try {
    assert.equal((await request(s.port, 'POST', '/api/door/open', { headers: auth })).status, 404);
    assert.equal((await request(s.port, 'POST', '/api/gate/toggle', { headers: auth })).status, 404);
  } finally {
    await s.close();
  }
});

test('POST /api/gate/(toggle|open|close) with {confirm:true}', async () => {
  const s = await startServer({ ctrlTiming: { minIntervalMs: 0 } });
  try {
    const t = await request(s.port, 'POST', '/api/gate/toggle', { headers: json, body: { confirm: true } });
    assert.equal(t.status, 200);
    assert.equal(t.json.ok, true);
    const o = await request(s.port, 'POST', '/api/gate/open', { headers: json, body: { confirm: true } });
    assert.equal(o.json.state, 'opening');
    const c = await request(s.port, 'POST', '/api/gate/close', { headers: auth });
    assert.equal(c.status, 200);
    assert.deepEqual(s.gate.calls, ['toggle', 'open', 'close']);
    assert.equal((await request(s.port, 'POST', '/api/gate/explode', { headers: auth })).status, 404);
  } finally {
    await s.close();
  }
});

test('POST /api/ring: accepted, then cooldown; 404 without a webhook source', async () => {
  const s = await startServer();
  try {
    const r1 = await request(s.port, 'POST', '/api/ring', { headers: auth });
    assert.deepEqual(r1.json, { ok: true, accepted: true });
    assert.deepEqual(s.pipeline.calls.find((c) => c[0] === 'start'), ['start', 'ring']);
    const r2 = await request(s.port, 'POST', '/api/ring', { headers: auth });
    assert.deepEqual(r2.json, { ok: true, accepted: false });
  } finally {
    await s.close();
  }
  const n = await startServer({ cfg: makeCfg({ ring: { sources: [{ type: 'hikvision-callstatus' }] } }) });
  try {
    const r = await request(n.port, 'POST', '/api/ring', { headers: auth });
    assert.equal(r.status, 404);
  } finally {
    await n.close();
  }
});

test('POST /api/mosaic/start and /stop', async () => {
  const s = await startServer();
  try {
    const r = await request(s.port, 'POST', '/api/mosaic/start', { headers: auth });
    assert.deepEqual(r.json, { ok: true });
    assert.deepEqual(s.pipeline.calls[0], ['start', 'api']);
    assert.ok(s.pipeline.touches >= 1);
    const st = await request(s.port, 'POST', '/api/mosaic/stop', { headers: auth });
    assert.deepEqual(st.json, { ok: true });
    assert.deepEqual(s.pipeline.calls.at(-1), ['stop', 'api']);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------- body limits / client log

test('bodies over 64 KB get 413', async () => {
  const big = 'x'.repeat(64 * 1024 + 1);
  const r = await request(S.port, 'POST', '/api/client-log', { headers: json, body: big });
  assert.equal(r.status, 413);
  assert.equal(r.json.error, 'payload-too-large');
  // chunked upload without content-length
  const r2 = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: S.port, method: 'POST', path: '/api/client-log', headers: { ...json, 'Transfer-Encoding': 'chunked' }, agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', (e) => (e.code === 'ECONNRESET' || e.code === 'EPIPE' ? resolve(413) : reject(e)));
    for (let i = 0; i < 20; i++) req.write('y'.repeat(8 * 1024));
    req.end();
  });
  assert.equal(r2, 413);
});

test('client log: POST lines, GET them back, 500-line ring buffer', async () => {
  const s = await startServer();
  try {
    const r = await request(s.port, 'POST', '/api/client-log', { headers: json, body: { lines: ['start', 'player ok', { a: 1 }] } });
    assert.deepEqual(r.json, { ok: true, count: 3 });
    const g = await request(s.port, 'GET', '/api/client-log', { headers: auth });
    assert.equal(g.json.lines.length, 3);
    assert.match(g.json.lines[0], /start$/);
    assert.match(g.json.lines[2], /\{"a":1\}$/);
    const many = Array.from({ length: 300 }, (_, i) => `l${i}`);
    await request(s.port, 'POST', '/api/client-log', { headers: json, body: { lines: many } });
    await request(s.port, 'POST', '/api/client-log', { headers: json, body: { lines: many } });
    const g2 = await request(s.port, 'GET', '/api/client-log', { headers: auth });
    assert.equal(g2.json.lines.length, 500);
    assert.match(g2.json.lines.at(-1), /l299$/);
    const bad = await request(s.port, 'POST', '/api/client-log', { headers: json, body: 'not json' });
    assert.equal(bad.status, 400);
    const bad2 = await request(s.port, 'POST', '/api/client-log', { headers: json, body: { nolines: 1 } });
    assert.equal(bad2.status, 400);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------- SSE

test('GET /api/events: state on connect, then ring and action events, pings', async () => {
  const s = await startServer({ timing: { pingMs: 100 }, ctrlTiming: { minIntervalMs: 0 } });
  const sse = await openSse(s.port, `/api/events?token=${TOKEN}`);
  try {
    assert.equal(sse.res.statusCode, 200);
    assert.match(sse.res.headers['content-type'], /^text\/event-stream/);
    assert.equal(sse.res.headers['access-control-allow-origin'], '*');
    const first = await sse.next((e) => e.event === 'state');
    const st = JSON.parse(first.data);
    assert.equal(st.version, VERSION);
    await request(s.port, 'POST', '/api/ring', { headers: auth });
    const ring = await sse.next((e) => e.event === 'ring');
    const rd = JSON.parse(ring.data);
    assert.equal(rd.source, 'webhook');
    assert.equal(typeof rd.at, 'number');
    await request(s.port, 'POST', '/api/door/open', { headers: auth });
    const action = JSON.parse((await sse.next((e) => e.event === 'action')).data);
    assert.deepEqual(Object.keys(action).sort(), ['at', 'cmd', 'error', 'kind', 'ms', 'ok', 'source']);
    assert.equal(action.kind, 'door');
    assert.equal(action.cmd, 'open');
    assert.equal(action.ok, true);
    const later = JSON.parse((await sse.next((e) => e.event === 'state')).data);
    assert.ok(later.ring.lastRingAt, 'state update after ring');
    await sse.next((e) => e.comment === 'ping', 1000);
    sse.close();
    const end = Date.now() + 1000;
    while (s.bus.listenerCount('ring') > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    assert.equal(s.bus.listenerCount('ring'), 0, 'SSE listeners removed when the client disconnects');
  } finally {
    sse.close();
    await s.close();
  }
});

test('SSE state events are throttled', async () => {
  const s = await startServer({ timing: { sseThrottleMs: 300 } });
  const sse = await openSse(s.port, `/api/events?token=${TOKEN}`);
  try {
    await sse.next((e) => e.event === 'state');
    for (let i = 0; i < 20; i++) s.bus.emit('state-changed');
    await new Promise((r) => setTimeout(r, 450));
    const states = sse.events.filter((e) => e.event === 'state').length;
    assert.ok(states >= 1 && states <= 2, `got ${states} state events`);
  } finally {
    sse.close();
    await s.close();
  }
});

// ---------------------------------------------------------------- snapshot / HLS / TS

test('GET /api/snapshot.jpg starts the pipeline and returns a JPEG; 503 without frames', async () => {
  const s = await startServer();
  try {
    const r = await request(s.port, 'GET', `/api/snapshot.jpg?token=${TOKEN}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'image/jpeg');
    assert.equal(r.body[0], 0xff);
    assert.equal(r.body[1], 0xd8);
    assert.deepEqual(s.pipeline.calls[0], ['start', 'snapshot']);
    s.pipeline.frameReady = false;
    const n = await request(s.port, 'GET', '/api/snapshot.jpg', { headers: auth });
    assert.equal(n.status, 503);
  } finally {
    await s.close();
  }
});

test('GET index.m3u8: starts the pipeline, no-cache; 503 + Retry-After when not ready', async () => {
  const s = await startServer();
  try {
    const r = await request(s.port, 'GET', `/stream/${TOKEN}/index.m3u8`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/vnd.apple.mpegurl');
    assert.equal(r.headers['cache-control'], 'no-cache');
    assert.match(r.body.toString(), /seg_000001\.ts/);
    assert.deepEqual(s.pipeline.calls.slice(0, 2), [['start', 'hls'], ['waitForPlaylist', 2]]);
    s.pipeline.playlistReady = false;
    const n = await request(s.port, 'GET', `/stream/${TOKEN}/index.m3u8`);
    assert.equal(n.status, 503);
    assert.equal(n.headers['retry-after'], '1');
  } finally {
    await s.close();
  }
});

test('segments: only ^seg_\\d+\\.ts$ is served; traversal is 404', async () => {
  const touches = S.pipeline.touches;
  const ok = await request(S.port, 'GET', `/stream/${TOKEN}/seg_000001.ts`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['content-type'], 'video/mp2t');
  assert.equal(ok.body.length, TS_PACKET * 2);
  assert.ok(S.pipeline.touches > touches, 'segment access touches the pipeline');
  const secretName = `secret-${path.basename(S.hlsDir)}.json`;
  const bad = [
    `/stream/${TOKEN}/seg_000001.ts.tmp`,
    `/stream/${TOKEN}/seg_999999.ts`,
    `/stream/${TOKEN}/foo.ts`,
    `/stream/${TOKEN}/../${secretName}`,
    `/stream/${TOKEN}/..%2F${secretName}`,
    `/stream/${TOKEN}/%2e%2e%2f${secretName}`,
    `/stream/${TOKEN}/seg_1.ts/../../x`,
    `/stream/${TOKEN}/sub/seg_000001.ts`,
  ];
  for (const p of bad) {
    const r = await request(S.port, 'GET', p);
    assert.ok(r.status === 404 || r.status === 401, `${p} -> ${r.status}`);
    assert.ok(!r.body.toString().includes('secret'), p);
  }
});

test('GET live.ts streams MPEG-TS from the fan-out starting at a PAT', { timeout: 5000 }, async () => {
  const s = await startServer();
  try {
    const data = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: s.port, path: `/stream/${TOKEN}/live.ts`, agent: false }, (res) => {
          assert.equal(res.statusCode, 200);
          assert.equal(res.headers['content-type'], 'video/mp2t');
          const chunks = [];
          let n = 0;
          res.on('data', (c) => {
            chunks.push(c);
            n += c.length;
            if (n >= TS_PACKET * 3) {
              res.destroy();
              resolve(Buffer.concat(chunks));
            }
          });
          res.on('error', () => {});
          const timer = setInterval(() => {
            if (s.pipeline.fanout.clientCount() === 0) return;
            clearInterval(timer);
            const pkt = (pid, pusi) => {
              const p = Buffer.alloc(TS_PACKET, 0xff);
              p[0] = 0x47;
              p[1] = (pusi ? 0x40 : 0) | (pid >> 8);
              p[2] = pid & 0xff;
              return p;
            };
            s.pipeline.fanout.push(Buffer.concat([pkt(0x100, true), pkt(0, true), pkt(0x1000, true), pkt(0x100, true), pkt(0x100, false)]));
          }, 5);
        })
        .on('error', reject);
    });
    assert.deepEqual(s.pipeline.calls[0], ['start', 'ts']);
    assert.ok(isPatStart(data, 0), 'stream starts with a PAT');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(s.pipeline.fanout.clientCount(), 0, 'client removed after disconnect');
  } finally {
    await s.close();
  }
});

test('live.ts: a request aborted during a cold start is dropped; a failed start answers 503', { timeout: 10000 }, async () => {
  const s = await startServer();
  try {
    // slow start (300 ms), the clients give up after 50 ms
    let added = 0;
    const origAdd = s.pipeline.addTsClient.bind(s.pipeline);
    s.pipeline.addTsClient = (res) => {
      added++;
      return origAdd(res);
    };
    s.pipeline.start = function (reason) {
      this.calls.push(['start', reason]);
      return new Promise((r) => setTimeout(() => {
        this.running = true;
        r();
      }, 300));
    };
    await Promise.all(
      Array.from({ length: 10 }, () => new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port: s.port, path: `/stream/${TOKEN}/live.ts`, agent: false }, (res) => res.resume());
        req.on('error', () => resolve());
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 50);
      })),
    );
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(added, 0, 'no fan-out client (and no tracked response) for an aborted request');
    assert.equal(s.pipeline.fanout.clientCount(), 0);

    // a start that fails: 503 + Retry-After at once instead of 200 with no data
    s.pipeline.running = false;
    s.pipeline.start = function (reason) {
      this.calls.push(['start', reason]);
      return Promise.resolve();
    };
    const t0 = Date.now();
    const r = await request(s.port, 'GET', `/stream/${TOKEN}/live.ts`);
    assert.equal(r.status, 503);
    assert.deepEqual(r.json, { error: 'stream-not-ready' });
    assert.equal(r.headers['retry-after'], '1');
    assert.ok(Date.now() - t0 < 1000);
  } finally {
    await s.close();
  }
});

test('public pairing/discovery routes send no CORS headers and refuse foreign origins', async () => {
  const evil = { Origin: 'http://evil.example' };
  const pre = await request(S.port, 'OPTIONS', '/api/pair/request', { headers: { ...evil, 'Access-Control-Request-Method': 'POST' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers['access-control-allow-origin'], undefined, 'the preflight fails in a browser');
  for (const [method, p, body] of [
    ['GET', '/api/info'],
    ['POST', '/api/pair/request', { name: 'Samsung TV', kind: 'tizen' }],
    ['GET', '/api/pair/status/0123456789abcdef0123456789abcdef'],
  ]) {
    const r = await request(S.port, method, p, { headers: { ...evil, 'Content-Type': 'text/plain' }, body });
    assert.equal(r.status, 403, `${method} ${p}`);
    assert.deepEqual(r.json, { error: 'forbidden-origin' });
    assert.equal(r.headers['access-control-allow-origin'], undefined);
    const nul = await request(S.port, method, p, { headers: { Origin: 'null' }, body });
    assert.equal(nul.status, 403, `${method} ${p} from a sandboxed frame`);
  }
  assert.equal(S.server.domofon.pairing.pending().length, 0, 'no pairing request was created from a foreign page');
  // native apps (no Origin) and the hub's own page work, without CORS headers
  const info = await request(S.port, 'GET', '/api/info');
  assert.equal(info.status, 200);
  assert.equal(info.headers['access-control-allow-origin'], undefined);
  const own = await request(S.port, 'GET', '/api/info', { headers: { Origin: `http://127.0.0.1:${S.port}` } });
  assert.equal(own.status, 200);
  // DNS rebinding: the attacker's domain is both Host and Origin
  const reb = await request(S.port, 'GET', '/api/info', { headers: { Host: `evil.example:${S.port}`, Origin: `http://evil.example:${S.port}` } });
  assert.equal(reb.status, 403);
  const mdns = await request(S.port, 'GET', '/api/info', { headers: { Host: `domofon.local:${S.port}`, Origin: `http://domofon.local:${S.port}` } });
  assert.equal(mdns.status, 200);
  // the authenticated API keeps CORS for the Tizen app (token in a header, never ambient)
  assert.equal((await request(S.port, 'GET', '/api/state', { headers: auth })).headers['access-control-allow-origin'], '*');
});

test('a gate command the accessory cannot do (Switch: open/close) gives 409 NOT_SUPPORTED', async () => {
  const gate = makeGate();
  gate.close = async () => {
    const e = new Error('brama w trybie przełącznika – tylko toggle');
    e.code = 'NOT_SUPPORTED';
    throw e;
  };
  gate.state = () => ({ type: 'homebridge-ui', accessory: 'Brama', resolved: true, kind: 'switch', error: null });
  const s = await startServer({ gate, ctrlTiming: { minIntervalMs: 0 } });
  try {
    const r = await request(s.port, 'POST', '/api/gate/close', { headers: json, body: {} });
    assert.equal(r.status, 409);
    assert.deepEqual(r.json, { ok: false, error: 'brama w trybie przełącznika – tylko toggle', code: 'NOT_SUPPORTED' });
    const st = (await request(s.port, 'GET', '/api/state', { headers: auth })).json;
    assert.equal(st.gate.kind, 'switch');
    assert.deepEqual(st.gate.commands, ['toggle'], 'clients can hide open/close');
  } finally {
    await s.close();
  }
});

/** Runs the status page's inline script against a tiny fake DOM; returns handles to drive it. */
async function runStatusPage({ token = TOKEN, state, me = { id: 'admin', name: 'Administrator', kind: 'other', scopes: ['admin'] }, answers = {}, stateStatus = 200 }) {
  const { renderStatusPage } = await import('../src/http/status-page.js');
  const vm = await import('node:vm');
  const html = renderStatusPage({ title: 'Domofon', version: 't' });
  const script = html.split('<script>')[1].split('</script>')[0];
  const byId = new Map();
  const buttons = [];
  function El(tag, attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.children = [];
    this.listeners = {};
    this.textContent = '';
    this.className = attrs.class || '';
    this.hidden = false;
    this.disabled = false;
    this.style = {};
    const cls = new Set(this.className.split(/\s+/).filter(Boolean));
    this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) };
  }
  El.prototype.getAttribute = function (k) { return this.attrs[k] ?? null; };
  El.prototype.setAttribute = function (k, v) { this.attrs[k] = String(v); };
  El.prototype.appendChild = function (c) { this.children.push(c); return c; };
  El.prototype.insertBefore = function (c) { this.children.unshift(c); return c; };
  El.prototype.removeChild = function (c) { this.children = this.children.filter((x) => x !== c); };
  El.prototype.addEventListener = function (t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); };
  El.prototype.click = function () { for (const f of this.listeners.click || []) f({}); };
  El.prototype.focus = function () {};
  El.prototype.select = function () {};
  Object.defineProperty(El.prototype, 'firstChild', { get() { return this.children[0] || null; } });
  Object.defineProperty(El.prototype, 'lastChild', { get() { return this.children.at(-1) || null; } });
  Object.defineProperty(El.prototype, 'childNodes', { get() { return this.children; } });
  html.replace(/<([a-z0-9]+)([^>]*)>/gi, (all, tag, attrStr) => {
    const attrs = {};
    attrStr.replace(/([\w-]+)="([^"]*)"/g, (m, k, v) => { attrs[k] = v; return ''; });
    const e = new El(tag, attrs);
    if (attrs.id) byId.set(attrs.id, e);
    if (tag === 'button' && attrs['data-act']) {
      e.textContent = { door: 'Otwórz furtkę', gate: 'Brama – otwórz / zamknij' }[attrs['data-act']] || attrs['data-act'];
      buttons.push(e);
    }
    return '';
  });
  const fetches = [];
  const timers = [];
  const ctx = {
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (t) => new El(t),
      querySelectorAll: (sel) => (sel === 'button[data-act]' ? buttons : []),
      addEventListener() {},
      visibilityState: 'hidden',
      body: new El('body'),
      execCommand: () => true,
    },
    location: { search: `?token=${token}`, origin: 'http://hub.test:8090' },
    URLSearchParams,
    navigator: {},
    window: { isSecureContext: false, confirm: () => true },
    Image: function () {},
    setInterval: () => 0,
    setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; },
    clearTimeout: () => {},
    Date,
    JSON,
    String,
    Math,
    Array,
    Promise,
    fetch: (path, opt) => {
      fetches.push({ path, method: opt.method, headers: opt.headers, body: opt.body ? JSON.parse(opt.body) : undefined });
      const failState = path === '/api/state' && stateStatus !== 200;
      const body = failState ? { error: 'unavailable' } : path === '/api/state' ? state : path === '/api/me' ? me : answers[path] || { ok: true, ms: 5 };
      return Promise.resolve({ status: failState ? stateStatus : 200, json: () => Promise.resolve(JSON.parse(JSON.stringify(body))) });
    },
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(script, ctx);
  await new Promise((r) => setTimeout(r, 20));
  const btn = (act) => buttons.find((b) => b.getAttribute('data-act') === act);
  return { html, byId, btn, fetches, actions: () => fetches.filter((f) => f.method === 'POST') };
}

test('status page: wicket and gate need a second click; stream links never show the token', async () => {
  const st = (await request(S.port, 'GET', '/api/state', { headers: auth })).json;
  st.gate.confirm = true;
  const page = await runStatusPage({ state: st });
  const door = page.btn('door');
  door.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(page.actions().length, 0, 'one click on „Otwórz furtkę” sends nothing');
  assert.equal(door.textContent, 'Kliknij ponownie, aby potwierdzić');
  door.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(page.actions().map((f) => f.path), ['/api/door/open']);
  assert.equal(page.actions()[0].headers['X-Domofon-Token'], TOKEN, 'POST carries the header token');
  const gate = page.btn('gate');
  gate.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(page.actions().length, 1, 'one click on the gate sends nothing');
  page.btn('door').click(); // a click elsewhere disarms the gate
  gate.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(page.actions().filter((f) => f.path === '/api/gate/toggle').length, 0);
  gate.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(page.actions().filter((f) => f.path === '/api/gate/toggle').length, 1);
  // gate.confirm false: one click
  const st2 = JSON.parse(JSON.stringify(st));
  st2.gate.confirm = false;
  const p2 = await runStatusPage({ state: st2 });
  p2.btn('gate').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(p2.actions().map((f) => f.path), ['/api/gate/toggle']);
  // links: masked text, real URL only in href / the copy button
  const links = page.byId.get('links');
  const texts = JSON.stringify(links.children.map((d) => d.children.map((c) => (c.children[0] ? c.children[0].textContent : c.textContent))));
  assert.ok(!texts.includes(TOKEN), texts);
  assert.ok(texts.includes('/stream/•••/index.m3u8') && texts.includes('/stream/•••/live.ts'), texts);
});

test('status page: a pairing request is approved only with the code typed from the device', async () => {
  const st = (await request(S.port, 'GET', '/api/state', { headers: auth })).json;
  st.clients = [];
  st.pairing = { pending: [{ requestId: 'ab'.repeat(16), name: 'Google TV', kind: 'android-tv', ip: '203.0.113.5', code: '482913', createdAt: 1, expiresAt: 2, ageMs: 1 }] };
  const page = await runStatusPage({ state: st });
  const tbody = page.byId.get('pending');
  const row = tbody.children[0];
  const all = JSON.stringify(row, (k, v) => (k === 'listeners' ? undefined : v));
  assert.ok(!all.includes('482913'), 'the code is not shown on the status page');
  const input = row.children[3].children[0];
  const approve = row.children[4].children[0];
  assert.equal(approve.textContent, 'Zatwierdź');
  approve.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(page.actions().length, 0, 'no code typed -> nothing sent');
  input.value = '482 913';
  approve.click();
  await new Promise((r) => setTimeout(r, 20));
  const sent = page.actions();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, '/api/pair/approve');
  assert.deepEqual(sent[0].body, { requestId: 'ab'.repeat(16), code: '482913' });
});

test('status page: the "no device ring source" banner and the call state of a ring source (§5.8)', async () => {
  const st = (await request(S.port, 'GET', '/api/state', { headers: auth })).json;
  assert.match(st.ring.warning, /^Dzwonek z domofonu nie jest podłączony – /, 'this hub has no device ring source');
  st.ring.sources = [
    { type: 'hikconnect-callstatus', state: 'running', lastStatus: 'idle', error: null },
    { type: 'webhook', state: 'running', lastStatus: null, error: null },
  ];
  const page = await runStatusPage({ state: st });
  assert.equal(page.byId.get('ringwarn').hidden, false);
  assert.equal(page.byId.get('ringwarntext').textContent, st.ring.warning);
  const cells = page.byId.get('ring').children.map((c) => [c.tagName, c.textContent, c.className]);
  assert.deepEqual(cells.slice(0, 2), [['DT', 'Uwaga', ''], ['DD', st.ring.warning, 'bad']]);
  assert.ok(cells.some((c) => c[1] === 'działa · stan: spoczynek (idle)' && c[2] === 'ok'), JSON.stringify(cells));
  const st2 = JSON.parse(JSON.stringify(st));
  st2.ring.warning = null;
  st2.ring.sources[0] = { type: 'hikconnect-callstatus', state: 'auth-failed', lastStatus: null, error: 'Hik-Connect: błędne hasło (kod 1014)' };
  const p2 = await runStatusPage({ state: st2 });
  assert.equal(p2.byId.get('ringwarn').hidden, true);
  const cells2 = p2.byId.get('ring').children.map((c) => [c.textContent, c.className]);
  assert.ok(!cells2.some((c) => c[0] === 'Uwaga'));
  assert.ok(cells2.some((c) => c[0] === 'błędne hasło lub zablokowane konto · Hik-Connect: błędne hasło (kod 1014)' && c[1] === 'bad'), JSON.stringify(cells2));
});

test('status page (hub 1.3.0): no wicket/gate button unless available; „wyłączona” vs „nie skonfigurowano”; a hidden button sends nothing', async () => {
  const st = (await request(S.port, 'GET', '/api/state', { headers: auth })).json;
  assert.deepEqual([st.door.enabled, st.door.available, st.gate.enabled, st.gate.available], [true, true, true, true]);
  const clone = (x) => JSON.parse(JSON.stringify(x));
  const devices = (p) => p.byId.get('devices').children.map((c) => [c.textContent, c.className]);
  const p0 = await runStatusPage({ state: st });
  assert.deepEqual([p0.btn('door').hidden, p0.btn('gate').hidden], [false, false]);
  assert.equal(devices(p0)[1][0], 'Otwórz furtkę (hikvision)');
  // the wicket switched off, the gate not configured
  const st1 = clone(st);
  Object.assign(st1.door, { enabled: false, available: false });
  Object.assign(st1.gate, { type: 'none', available: false });
  const p1 = await runStatusPage({ state: st1 });
  assert.equal(p1.btn('door').hidden, true);
  assert.equal(p1.btn('gate').hidden, true);
  assert.equal(p1.btn('ring').hidden, false, 'the other buttons stay');
  const d1 = devices(p1);
  assert.deepEqual(d1[0], ['Furtka', '']);
  assert.deepEqual(d1[1], ['wyłączona', 'muted']);
  assert.deepEqual(d1[5], ['nie skonfigurowano', 'muted']);
  for (const act of ['door', 'door', 'gate', 'gate']) p1.btn(act).click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(p1.actions().length, 0, 'nothing is sent for an unavailable device, also not on a second click');
  assert.match(p1.byId.get('result').textContent, /^Brama – niedostępna/);
  // switched off but its integration type is still known: still „wyłączona”, never the label/type
  const st2 = clone(st);
  Object.assign(st2.gate, { enabled: false, available: false });
  const p2 = await runStatusPage({ state: st2 });
  assert.deepEqual([p2.btn('door').hidden, p2.btn('gate').hidden], [false, true]);
  assert.deepEqual(devices(p2)[5], ['wyłączona', 'muted']);
  // a viewer without control: hidden by the scope even when available
  const p3 = await runStatusPage({ state: st, me: { id: 'viewer', name: 'Podgląd', kind: 'web', scopes: ['view'] } });
  assert.deepEqual([p3.btn('door').hidden, p3.btn('gate').hidden], [true, true]);
  // an older hub without enabled/available: the type decides
  const st4 = clone(st);
  for (const k of ['enabled', 'available']) {
    delete st4.door[k];
    delete st4.gate[k];
  }
  st4.gate.type = 'none';
  const p4 = await runStatusPage({ state: st4 });
  assert.deepEqual([p4.btn('door').hidden, p4.btn('gate').hidden], [false, true]);
  // the hub's DISABLED answer (e.g. the config changed in between) gets a Polish text
  const p5 = await runStatusPage({ state: st, answers: { '/api/door/open': { ok: false, error: 'disabled', code: 'DISABLED' } } });
  p5.btn('door').click();
  p5.btn('door').click();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(p5.actions().map((f) => f.path), ['/api/door/open']);
  assert.equal(p5.byId.get('result').textContent, 'Błąd: wyłączono na serwerze');
});

test('status page (hub 1.3.0): before any state the wicket/gate buttons are hidden and stay hidden while /api/state fails', async () => {
  const st = (await request(S.port, 'GET', '/api/state', { headers: auth })).json;
  for (const stateStatus of [503, 401]) {
    const p = await runStatusPage({ state: st, stateStatus });
    // the HTML itself hides them, so nothing shows before the script has run
    assert.match(p.html, /<button data-act="door" hidden>Otwórz furtkę<\/button>/);
    assert.match(p.html, /<button data-act="gate" hidden>Brama – otwórz \/ zamknij<\/button>/);
    // /api/me (admin) answered, /api/state did not: no state = not available
    assert.deepEqual([p.btn('door').hidden, p.btn('gate').hidden], [true, true], `HTTP ${stateStatus}`);
    assert.equal(p.btn('ring').hidden, false, 'the other buttons follow the scopes only');
    for (const act of ['door', 'door', 'gate', 'gate']) p.btn(act).click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(p.actions().length, 0, 'nothing is sent before a state says the device is available');
  }
});

// ---------------------------------------------------------------- main.js as a process

const FFMPEG = process.env.FFMPEG_PATH || (fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
const HAVE_FFMPEG = spawnSync(FFMPEG, ['-version'], { stdio: 'ignore' }).status === 0;
const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));

async function freePort() {
  const srv = http.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

function runMain(configPath, env = {}) {
  const child = spawn(process.execPath, [MAIN, '--config', configPath], {
    env: { ...process.env, DOMOFON_LOG_LEVEL: 'debug', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, exited, output: () => out };
}

test('main.js: starts, serves, handles a ring, exits cleanly on SIGTERM', { timeout: 30000, skip: !HAVE_FFMPEG && 'ffmpeg not found' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const hlsDir = path.join(dir, 'hls');
  const token = 'main-process-token-0123456789abcdef';
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      server: { port, bind: '127.0.0.1', token },
      cameras: [{ url: 'lavfi:color=c=red:s=320x180:r=15' }, { url: '' }, { url: '' }],
      mosaic: { width: 320, height: 180, bitrateKbps: 300, hlsDir, ffmpegPath: FFMPEG },
      door: { type: 'none' },
      gate: { type: 'none' },
      ring: { sources: [{ type: 'webhook' }] },
      tv: { host: null },
      discovery: { mdns: false }, // never advertise on the LAN from a test
    }),
    { mode: 0o600 },
  );
  const app = runMain(cfgPath);
  t.after(() => app.child.kill('SIGKILL'));
  const base = `http://127.0.0.1:${port}`;
  const end = Date.now() + 10000;
  for (;;) {
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > end) assert.fail(`main.js did not come up:\n${app.output()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  const h = { 'X-Domofon-Token': token };
  assert.equal((await fetch(`${base}/api/state`)).status, 401);
  const ring = await (await fetch(`${base}/api/ring`, { method: 'POST', headers: h })).json();
  assert.deepEqual(ring, { ok: true, accepted: true });
  const pl = await fetch(`${base}/stream/${token}/index.m3u8`);
  assert.equal(pl.status, 200);
  assert.match(await pl.text(), /seg_\d+\.ts/);
  const st = await (await fetch(`${base}/api/state`, { headers: h })).json();
  assert.equal(st.mosaic.running, true);
  assert.equal(st.mosaic.reason, 'ring', 'the ring pre-warmed the mosaic');
  assert.equal(st.cameras[0].state, 'live');
  assert.ok(st.ring.lastRingAt > 0);
  const cfgRes = await (await fetch(`${base}/api/config`, { headers: h })).json();
  assert.equal(cfgRes.stream.hls, `/stream/${token}/index.m3u8`);

  app.child.kill('SIGTERM');
  const { code } = await app.exited;
  assert.equal(code, 0, app.output());
  const log = app.output();
  assert.ok(!log.includes(token), 'the token never appears in the log');
  assert.match(log, /Zatrzymano\./);
  const left = spawnSync('pgrep', ['-f', hlsDir], { encoding: 'utf8' });
  assert.equal(left.stdout.trim(), '', 'no encoder ffmpeg left behind');
});

test('main.js: config errors are printed in Polish with exit code 2, without secrets', { timeout: 10000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ server: { token: 'short' }, cameras: [{ url: 'ftp://admin:VerySecret77@127.0.0.1/x' }], door: { type: 'none' }, gate: { type: 'none' } }),
    { mode: 0o600 },
  );
  const app = runMain(cfgPath);
  const { code } = await app.exited;
  assert.equal(code, 2);
  const out = app.output();
  assert.match(out, /Błąd konfiguracji/);
  assert.match(out, /server\.token/);
  assert.match(out, /dokładnie 3 kamery/);
  assert.ok(!out.includes('VerySecret77'));
});
