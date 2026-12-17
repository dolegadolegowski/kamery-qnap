// Mock RFC 6455 WebSocket server (server side of the framing). Binds 127.0.0.1:0 only.
//
//   const wss = await startMockWsServer({
//     server,              // optional existing http/https server to attach to (else a new http one)
//     tls,                 // optional { key, cert } -> https server (wss://)
//     path,                // optional: only accept this pathname (others get 404)
//     handshake,           // optional { status: 403 } to refuse, or { badAccept: true }
//     onConnection(conn, req) { … },
//   });
//   wss.port, wss.url ('ws://127.0.0.1:<port>' or 'wss://…'), wss.connections [MockWsConnection]
//   await wss.close()
//
//   MockWsConnection (EventEmitter): events 'message' (text), 'close' ({code, reason})
//     conn.url, conn.query (URLSearchParams), conn.headers
//     conn.messages [text]  conn.frames [{fin, opcode, masked, length}]  conn.pongs [Buffer]
//     conn.closeFrames [{code, reason}]  conn.unmaskedFrames (count of protocol violations)
//     conn.send(text) / conn.sendBinary(buf) / conn.sendFrame(opcode, payload, fin)
//     conn.sendFragmented(text, parts, { pingBetween })   splits into continuation frames
//     conn.ping(payload) / conn.close(code, reason) / conn.destroy()
//     conn.sendRawHeader(opcode, declaredLength)          header only (for size-limit tests)

import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { listen, closeServer, trackSockets } from './util.js';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function acceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

/** Unmasked server frame. */
export function encodeServerFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | opcode, len]);
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  return Buffer.concat([header, data]);
}

export class MockWsConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.headers = req.headers;
    this.url = req.url;
    this.query = new URL(req.url, 'http://127.0.0.1').searchParams;
    this.messages = [];
    this.frames = [];
    this.pongs = [];
    this.closeFrames = [];
    this.unmaskedFrames = 0;
    this.closed = false;
    this._buf = Buffer.alloc(0);
    this._frag = null;
    this._closeSent = false;
    socket.on('data', (c) => this._onData(c));
    socket.on('error', () => {});
    socket.on('close', () => {
      this.closed = true;
      this.emit('close', this.closeFrames[this.closeFrames.length - 1] || { code: 1006, reason: '' });
    });
  }

  _write(buf) {
    if (!this.socket.destroyed) this.socket.write(buf);
  }

  send(text) {
    this._write(encodeServerFrame(0x1, Buffer.from(String(text))));
  }

  sendBinary(buf) {
    this._write(encodeServerFrame(0x2, Buffer.from(buf)));
  }

  sendFrame(opcode, payload, fin = true) {
    this._write(encodeServerFrame(opcode, payload, fin));
  }

  sendRawHeader(opcode, declaredLength) {
    const header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(Math.floor(declaredLength / 0x100000000), 2);
    header.writeUInt32BE(declaredLength >>> 0, 6);
    this._write(header);
  }

  sendFragmented(text, parts = 3, { pingBetween = false } = {}) {
    const data = Buffer.from(String(text));
    const size = Math.ceil(data.length / parts);
    for (let i = 0; i < parts; i++) {
      const chunk = data.subarray(i * size, Math.min(data.length, (i + 1) * size));
      const opcode = i === 0 ? 0x1 : 0x0;
      this._write(encodeServerFrame(opcode, chunk, i === parts - 1));
      if (pingBetween && i < parts - 1) this._write(encodeServerFrame(0x9, Buffer.from(`ping-${i}`)));
    }
  }

  ping(payload = 'hello') {
    this._write(encodeServerFrame(0x9, Buffer.from(payload)));
  }

  close(code = 1000, reason = '') {
    if (this._closeSent) return;
    this._closeSent = true;
    const r = Buffer.from(reason);
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    this._write(encodeServerFrame(0x8, p));
  }

  destroy() {
    this.socket.destroy();
  }

  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);
    for (;;) {
      const b = this._buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = b.readUInt32BE(6);
        off = 10;
      }
      let mask = null;
      if (masked) {
        if (b.length < off + 4) return;
        mask = b.subarray(off, off + 4);
        off += 4;
      }
      if (b.length < off + len) return;
      const payload = Buffer.from(b.subarray(off, off + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this._buf = b.subarray(off + len);
      if (!masked) this.unmaskedFrames++;
      this.frames.push({ fin, opcode, masked, length: len });
      this._onFrame(fin, opcode, payload);
    }
  }

  _onFrame(fin, opcode, payload) {
    if (opcode === 0x1 || opcode === 0x0) {
      if (opcode === 0x1) this._frag = [];
      if (!this._frag) return;
      this._frag.push(payload);
      if (fin) {
        const text = Buffer.concat(this._frag).toString('utf8');
        this._frag = null;
        this.messages.push(text);
        this.emit('message', text);
      }
    } else if (opcode === 0x9) {
      this._write(encodeServerFrame(0xa, payload));
    } else if (opcode === 0xa) {
      this.pongs.push(payload);
      this.emit('pong', payload);
    } else if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      this.closeFrames.push({ code, reason });
      if (!this._closeSent) {
        this._closeSent = true;
        this._write(encodeServerFrame(0x8, payload.subarray(0, 2)));
      }
      this.socket.end();
    }
  }
}

export async function startMockWsServer({ server, tls, path, handshake, onConnection } = {}) {
  const own = !server;
  const srv = server || (tls ? https.createServer(tls) : http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  }));
  const sockets = own ? trackSockets(srv) : null;
  const connections = [];
  srv.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path && pathname !== path) {
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    if (handshake && handshake.status) {
      socket.end(`HTTP/1.1 ${handshake.status} Refused\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = handshake && handshake.badAccept ? 'invalid-accept-key' : acceptKey(key);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const conn = new MockWsConnection(socket, req);
    connections.push(conn);
    if (onConnection) {
      try {
        onConnection(conn, req);
      } catch {
        socket.destroy();
      }
    }
  });
  let port;
  if (own) port = await listen(srv);
  else port = srv.address().port;
  const scheme = tls || srv instanceof https.Server ? 'wss' : 'ws';
  return {
    server: srv,
    port,
    url: `${scheme}://127.0.0.1:${port}`,
    connections,
    async close() {
      for (const c of connections) c.socket.destroy();
      if (own) await closeServer(srv, sockets);
    },
  };
}
