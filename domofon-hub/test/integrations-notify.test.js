// createNotifier: parallel fire-and-forget calls that never throw.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createNotifier, NOTIFY_TIMEOUT_MS } from '../src/integrations/notify.js';
import { listen, closeServer, trackSockets, readBody, sleep, freePort } from './mocks/util.js';

const T = { timeout: 15000 };

describe('createNotifier', () => {
  let server;
  let sockets;
  let base;
  const hits = [];
  before(async () => {
    server = http.createServer(async (req, res) => {
      const body = (await readBody(req)).toString();
      hits.push({ method: req.method, url: req.url, body, at: Date.now() });
      if (req.url.startsWith('/slow')) await sleep(Number(new URL(req.url, 'http://x').searchParams.get('ms') || 300));
      if (req.url.startsWith('/fail')) {
        res.writeHead(500);
        res.end('no');
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    sockets = trackSockets(server);
    base = `http://127.0.0.1:${await listen(server)}`;
  });
  after(async () => {
    await closeServer(server, sockets);
  });

  test('sends every configured call in parallel and reports results', T, async () => {
    hits.length = 0;
    const n = createNotifier({
      onRing: [
        { method: 'GET', url: `${base}/slow/a?ms=200` },
        { method: 'POST', url: `${base}/slow/b?ms=200`, body: 'x' },
        { url: `${base}/doorbell?Furtka` },
      ],
    });
    assert.equal(n.count, 3);
    const t0 = Date.now();
    const res = await n.onRing({ at: Date.now(), source: 'test' });
    const took = Date.now() - t0;
    assert.ok(took < 380, `parallel, took ${took} ms`);
    assert.deepEqual(res.map((r) => r.ok), [true, true, true]);
    assert.equal(hits.length, 3);
    assert.ok(hits.some((h) => h.method === 'POST' && h.body === 'x'));
    assert.ok(hits.some((h) => h.url === '/doorbell?Furtka' && h.method === 'GET'));
  });

  test('never throws: HTTP errors, refused connections, bad urls, timeouts', T, async () => {
    const port = await freePort();
    const warnings = [];
    const log = { warn: (...a) => warnings.push(a.join(' ')), debug() {}, info() {}, error() {} };
    const n = createNotifier(
      {
        onRing: [
          { url: `${base}/fail` },
          { url: `http://127.0.0.1:${port}/x` },
          { url: 'not a url' },
          { url: '' },
          { url: `${base}/slow/t?ms=600`, timeoutMs: 100 },
          null,
        ],
      },
      { log },
    );
    const res = await n.onRing({});
    assert.equal(res.length, 5);
    assert.ok(res.every((r) => r.ok === false));
    assert.deepEqual(res.map((r) => r.code), ['HTTP', 'NET', 'CONFIG', 'CONFIG', 'TIMEOUT']);
    assert.equal(warnings.length, 5);
  });

  test('default timeout is 3 s', T, () => {
    assert.equal(NOTIFY_TIMEOUT_MS, 3000);
  });

  test('missing or empty config is a no-op; a throwing logger is harmless', T, async () => {
    assert.deepEqual(await createNotifier(undefined).onRing(), []);
    assert.deepEqual(await createNotifier({}).onRing(), []);
    assert.deepEqual(await createNotifier({ onRing: 'nope' }).onRing(), []);
    const bad = { warn() { throw new Error('logger broken'); } };
    const res = await createNotifier({ onRing: [{ url: 'bad' }] }, { log: bad }).onRing();
    assert.equal(res[0].ok, false);
  });

  test('credentials in a notify URL are not logged', T, async () => {
    const port = await freePort();
    const lines = [];
    const log = { warn: (...a) => lines.push(a.join(' ')) };
    await createNotifier({ onRing: [{ url: `http://user:topsecret@127.0.0.1:${port}/x?token=abc123` }] }, { log }).onRing();
    assert.equal(lines.length, 1);
    assert.ok(!lines[0].includes('topsecret'));
    assert.ok(!lines[0].includes('abc123'));
  });
});
