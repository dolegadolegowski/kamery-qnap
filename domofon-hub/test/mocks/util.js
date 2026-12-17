// Shared helpers for the mock servers and tests (no test runs here).
//
//   listen(server)            -> Promise<port>  binds 127.0.0.1 on port 0 (never a LAN address)
//   closeServer(server, sockets) -> Promise     closes the server and destroys tracked sockets
//   trackSockets(server)      -> Set<Socket>    every connection, so close() never hangs
//   readBody(req, limit)      -> Promise<Buffer>
//   sendJson(res, status, obj, headers?)
//   waitFor(predicate, { timeoutMs=3000, stepMs=10, message })  -> Promise (rejects on timeout)
//   sleep(ms)
//   freePort()                -> Promise<port> a port that was free a moment ago (for "TV off" tests)

import net from 'node:net';

export function trackSockets(server) {
  const sockets = new Set();
  const add = (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  };
  server.on('connection', add);
  server.on('secureConnection', add);
  return sockets;
}

export function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

export function closeServer(server, sockets) {
  return new Promise((resolve) => {
    if (sockets) for (const s of sockets) s.destroy();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

export function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function sendJson(res, status, obj, headers = {}) {
  const body = obj === undefined ? '' : JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(pred, { timeoutMs = 3000, stepMs = 10, message = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${message}`);
    await sleep(stepMs);
  }
}

export async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}
