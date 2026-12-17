// Minimal WebSocket client against the mock WebSocket server (plain ws:, plus wss: when openssl exists).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { connectWs, wsAcceptKey, encodeClientFrame } from '../src/integrations/ws-client.js';
import { startMockWsServer } from './mocks/ws-server.js';
import { waitFor, freePort, sleep } from './mocks/util.js';

const T = { timeout: 10000 };

function nextMessage(ws, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no message')), timeoutMs);
    ws.once('message', (data, isBinary) => {
      clearTimeout(t);
      resolve({ data, isBinary });
    });
  });
}

function nextClose(ws, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('no close')), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(t);
      resolve({ code, reason });
    });
  });
}

describe('ws-client basics', () => {
  test('accept key matches RFC 6455 example; client frames are masked', T, () => {
    assert.equal(wsAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
    const f = encodeClientFrame(0x1, Buffer.from('Hello'));
    assert.equal(f[0], 0x81);
    assert.equal(f[1], 0x80 | 5);
    const mask = f.subarray(2, 6);
    const data = Buffer.from(f.subarray(6).map((b, i) => b ^ mask[i & 3]));
    assert.equal(data.toString(), 'Hello');
    const big = encodeClientFrame(0x1, Buffer.alloc(70000, 0x61));
    assert.equal(big[1], 0x80 | 127);
    const mid = encodeClientFrame(0x1, Buffer.alloc(300, 0x61));
    assert.equal(mid[1], 0x80 | 126);
    assert.equal(mid.readUInt16BE(2), 300);
  });
});

describe('ws-client against the mock server', () => {
  let srv;
  before(async () => {
    srv = await startMockWsServer({
      onConnection(conn) {
        conn.on('message', (text) => {
          if (text === 'echo-big') conn.send('x'.repeat(70000));
          else if (text.startsWith('echo:')) conn.send(text.slice(5));
          else if (text === 'fragment') conn.sendFragmented('fragmented hello world', 4, { pingBetween: true });
          else if (text === 'ping-me') conn.ping('are-you-there');
          else if (text === 'close-me') conn.close(4001, 'bye');
          else if (text === 'too-big') conn.sendRawHeader(0x1, 2 * 1024 * 1024);
          else if (text === 'too-big-fragments') {
            conn.sendFrame(0x1, Buffer.alloc(600 * 1024, 0x61), false);
            conn.sendFrame(0x0, Buffer.alloc(600 * 1024, 0x61), true);
          } else if (text === 'binary') conn.sendBinary(Buffer.from([1, 2, 3]));
        });
      },
    });
  });
  after(async () => {
    await srv.close();
  });

  test('connects, sends masked text, receives text (small and 64-bit length)', T, async () => {
    const ws = await connectWs(`${srv.url}/path?x=1`, { timeoutMs: 2000 });
    try {
      const conn = srv.connections[srv.connections.length - 1];
      assert.equal(conn.url, '/path?x=1');
      const p = nextMessage(ws);
      ws.send('echo:zażółć gęślą jaźń');
      const m = await p;
      assert.equal(m.data, 'zażółć gęślą jaźń');
      assert.equal(m.isBinary, false);
      const p2 = nextMessage(ws);
      ws.send('echo-big');
      assert.equal((await p2).data.length, 70000);
      assert.ok(conn.frames.length >= 2);
      assert.equal(conn.unmaskedFrames, 0, 'every client frame is masked');
      assert.ok(conn.frames.every((f) => f.masked));
      const p3 = nextMessage(ws);
      ws.send('binary');
      const b = await p3;
      assert.equal(b.isBinary, true);
      assert.deepEqual([...b.data], [1, 2, 3]);
    } finally {
      ws.close();
    }
  });

  test('reassembles fragmented messages with interleaved pings', T, async () => {
    const ws = await connectWs(srv.url, { timeoutMs: 2000 });
    try {
      const conn = srv.connections[srv.connections.length - 1];
      const p = nextMessage(ws);
      ws.send('fragment');
      assert.equal((await p).data, 'fragmented hello world');
      await waitFor(() => conn.pongs.length === 3, { timeoutMs: 2000 });
      assert.deepEqual(conn.pongs.map(String), ['ping-0', 'ping-1', 'ping-2']);
    } finally {
      ws.close();
    }
  });

  test('answers ping with pong carrying the same payload', T, async () => {
    const ws = await connectWs(srv.url, { timeoutMs: 2000 });
    try {
      const conn = srv.connections[srv.connections.length - 1];
      ws.send('ping-me');
      await waitFor(() => conn.pongs.length === 1, { timeoutMs: 2000 });
      assert.equal(conn.pongs[0].toString(), 'are-you-there');
    } finally {
      ws.close();
    }
  });

  test('server-initiated close: client echoes the close frame and emits close once', T, async () => {
    const ws = await connectWs(srv.url, { timeoutMs: 2000 });
    const conn = srv.connections[srv.connections.length - 1];
    let closes = 0;
    ws.on('close', () => closes++);
    const p = nextClose(ws);
    ws.send('close-me');
    const c = await p;
    assert.equal(c.code, 4001);
    assert.equal(c.reason, 'bye');
    await waitFor(() => conn.closeFrames.length === 1, { timeoutMs: 2000 });
    assert.equal(conn.closeFrames[0].code, 4001);
    await sleep(50);
    assert.equal(closes, 1);
    assert.throws(() => ws.send('late'), (err) => err.code === 'WS_CLOSED');
  });

  test('client-initiated close completes the handshake', T, async () => {
    const ws = await connectWs(srv.url, { timeoutMs: 2000 });
    const conn = srv.connections[srv.connections.length - 1];
    const p = nextClose(ws);
    ws.close(1000, 'done');
    const c = await p;
    assert.equal(c.code, 1000);
    assert.deepEqual(conn.closeFrames[0], { code: 1000, reason: 'done' });
    ws.close(); // idempotent
  });

  test('a frame declaring more than 1 MB is a protocol error (1009)', T, async () => {
    const ws = await connectWs(srv.url, { timeoutMs: 2000 });
    const conn = srv.connections[srv.connections.length - 1];
    const errors = [];
    ws.on('error', (e) => errors.push(e));
    const p = nextClose(ws);
    ws.send('too-big');
    const c = await p;
    assert.equal(c.code, 1009);
    assert.equal(errors[0].code, 'WS_PROTOCOL');
    await waitFor(() => conn.closeFrames.length === 1, { timeoutMs: 2000 });
    assert.equal(conn.closeFrames[0].code, 1009);
  });

  test('fragments adding up to more than 1 MB are a protocol error', T, async () => {
    const ws = await connectWs(srv.url, { timeoutMs: 2000 });
    const errors = [];
    let messages = 0;
    ws.on('error', (e) => errors.push(e));
    ws.on('message', () => messages++);
    const p = nextClose(ws, 3000);
    ws.send('too-big-fragments');
    const c = await p;
    assert.equal(c.code, 1009);
    assert.equal(messages, 0);
    assert.equal(errors[0].code, 'WS_PROTOCOL');
  });

  test('no error listener: protocol errors do not crash the process', T, async () => {
    const ws = await connectWs(srv.url, { timeoutMs: 2000 });
    const p = nextClose(ws);
    ws.send('too-big');
    assert.equal((await p).code, 1009);
  });
});

describe('ws-client handshake failures', () => {
  test('non-101 response -> WS_HANDSHAKE', T, async () => {
    const srv = await startMockWsServer({ handshake: { status: 403 } });
    try {
      await assert.rejects(connectWs(srv.url, { timeoutMs: 2000 }), (err) => err.code === 'WS_HANDSHAKE' && err.status === 403);
    } finally {
      await srv.close();
    }
  });

  test('wrong Sec-WebSocket-Accept -> WS_HANDSHAKE', T, async () => {
    const srv = await startMockWsServer({ handshake: { badAccept: true } });
    try {
      await assert.rejects(connectWs(srv.url, { timeoutMs: 2000 }), (err) => err.code === 'WS_HANDSHAKE');
    } finally {
      await srv.close();
    }
  });

  test('connection refused -> NET; bad url -> CONFIG; silent server -> TIMEOUT', T, async () => {
    const port = await freePort();
    await assert.rejects(connectWs(`ws://127.0.0.1:${port}/`, { timeoutMs: 1000 }), (err) => err.code === 'NET');
    await assert.rejects(connectWs('http://127.0.0.1/', {}), (err) => err.code === 'CONFIG');
    const net = await import('node:net');
    const sockets = new Set();
    const silent = net.createServer((s) => sockets.add(s));
    await new Promise((r) => silent.listen(0, '127.0.0.1', r));
    try {
      await assert.rejects(connectWs(`ws://127.0.0.1:${silent.address().port}/`, { timeoutMs: 150 }), (err) => err.code === 'TIMEOUT');
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => silent.close(r));
    }
  });
});

describe('ws-client over TLS (wss:)', () => {
  let dir = null;
  let tlsOpts = null;
  before(() => {
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-wss-'));
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1'],
        { stdio: 'ignore', timeout: 15000 },
      );
      tlsOpts = { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) };
    } catch {
      tlsOpts = null;
    }
  });
  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('self-signed wss works with rejectUnauthorized:false and fails with true', { timeout: 20000 }, async (t) => {
    if (!tlsOpts) {
      t.skip('openssl not available');
      return;
    }
    const srv = await startMockWsServer({
      tls: tlsOpts,
      onConnection(conn) {
        conn.on('message', (m) => conn.send(`tls:${m}`));
      },
    });
    try {
      assert.ok(srv.url.startsWith('wss://'));
      const ws = await connectWs(srv.url, { rejectUnauthorized: false, timeoutMs: 3000 });
      const p = nextMessage(ws);
      ws.send('hi');
      assert.equal((await p).data, 'tls:hi');
      ws.close();
      await nextClose(ws).catch(() => {});
      await assert.rejects(connectWs(srv.url, { rejectUnauthorized: true, timeoutMs: 3000 }), (err) => err.code === 'NET');
    } finally {
      await srv.close();
    }
  });
});
