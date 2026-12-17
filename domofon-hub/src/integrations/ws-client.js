// Minimal RFC 6455 WebSocket client with zero dependencies. Contract: DESIGN.md §5.3.
//
//   const ws = await connectWs(url, { rejectUnauthorized, timeoutMs, headers, maxPayload })
//   ws.send(text)              // masked text frame
//   ws.close(code?, reason?)   // close handshake, socket destroyed after 1 s at most
//   ws.on('message', (data, isBinary) => …)   data is a string for text frames
//   ws.on('close', (code, reason) => …)       emitted exactly once
//   ws.on('error', (err) => …)                only emitted when a listener is attached
//
// Supports ws: and wss:, masks every client frame, reassembles fragmented messages
// (continuation frames, with control frames interleaved), answers ping with pong and
// completes the close handshake. A message larger than maxPayload (1 MB) is a protocol
// error (close 1009). Error codes: CONFIG, TIMEOUT, NET, WS_HANDSHAKE, WS_PROTOCOL, WS_CLOSED.

import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { makeError } from './digest.js';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const MAX_PAYLOAD = 1024 * 1024;

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

export function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

/** Encode one client frame (always masked). */
export function encodeClientFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    frame.writeUInt32BE(len >>> 0, 6);
  }
  const mask = crypto.randomBytes(4);
  mask.copy(frame, headerLen);
  const off = headerLen + 4;
  for (let i = 0; i < len; i++) frame[off + i] = data[i] ^ mask[i & 3];
  return frame;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

class WsClient extends EventEmitter {
  constructor(socket, head, { maxPayload = MAX_PAYLOAD } = {}) {
    super();
    this._socket = socket;
    // Bytes that arrived together with the 101 response are parsed on the next turn, after the
    // caller of connectWs() has had a chance to attach its 'message' listener.
    this._buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    this._frag = null; // { opcode, parts, size }
    this._maxPayload = maxPayload;
    this.readyState = 'open';
    this._closeSent = false;
    this._closeEmitted = false;
    this._closeCode = 1006;
    this._closeReason = '';
    this._closeTimer = null;

    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => this._emitError(makeError('NET', `WebSocket: ${err.message}`, { cause: err })));
    socket.on('close', () => this._finalize());
    if (this._buf.length) setImmediate(() => this._onData(Buffer.alloc(0)));
  }

  _emitError(err) {
    if (this.listenerCount('error') > 0) this.emit('error', err);
  }

  send(text) {
    if (this.readyState !== 'open') throw makeError('WS_CLOSED', 'WebSocket jest zamknięty');
    this._socket.write(encodeClientFrame(OP_TEXT, Buffer.from(String(text), 'utf8')));
  }

  sendBinary(buf) {
    if (this.readyState !== 'open') throw makeError('WS_CLOSED', 'WebSocket jest zamknięty');
    this._socket.write(encodeClientFrame(OP_BINARY, Buffer.from(buf)));
  }

  ping(payload = '') {
    if (this.readyState !== 'open') throw makeError('WS_CLOSED', 'WebSocket jest zamknięty');
    this._socket.write(encodeClientFrame(OP_PING, Buffer.from(payload)));
  }

  close(code = 1000, reason = '') {
    if (this.readyState === 'closed') return;
    if (!this._closeSent) this._sendClose(code, reason);
    this.readyState = 'closing';
    if (!this._closeTimer) {
      this._closeTimer = setTimeout(() => this._socket.destroy(), 1000);
      this._closeTimer.unref?.();
    }
  }

  _sendClose(code, reason) {
    this._closeSent = true;
    let payload = Buffer.alloc(0);
    if (code) {
      const r = Buffer.from(String(reason || ''), 'utf8').subarray(0, 123);
      payload = Buffer.allocUnsafe(2 + r.length);
      payload.writeUInt16BE(code, 0);
      r.copy(payload, 2);
    }
    try {
      this._socket.write(encodeClientFrame(OP_CLOSE, payload));
    } catch {
      /* socket already gone */
    }
  }

  _protocolError(closeCode, message) {
    if (this.readyState === 'closed') return;
    this._emitError(makeError('WS_PROTOCOL', `WebSocket: ${message}`, { closeCode }));
    this._closeCode = closeCode;
    this._closeReason = message;
    if (!this._closeSent) this._sendClose(closeCode, '');
    this.readyState = 'closing';
    this._buf = Buffer.alloc(0);
    this._frag = null;
    this._dead = true;
    setTimeout(() => this._socket.destroy(), 50).unref?.();
  }

  _finalize() {
    clearTimeout(this._closeTimer);
    this.readyState = 'closed';
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this.emit('close', this._closeCode, this._closeReason);
  }

  _onData(chunk) {
    if (this._dead) return;
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    for (;;) {
      if (this._dead) return;
      const buf = this._buf;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const hi = buf.readUInt32BE(2);
        const lo = buf.readUInt32BE(6);
        if (hi !== 0) return this._protocolError(1009, 'ramka zbyt duża');
        len = lo;
        off = 10;
      }
      if (rsv) return this._protocolError(1002, 'ustawione bity RSV');
      if (masked) return this._protocolError(1002, 'serwer zamaskował ramkę');
      const isControl = opcode >= 0x8;
      if (isControl && (!fin || len > 125)) return this._protocolError(1002, 'nieprawidłowa ramka kontrolna');
      if (len > this._maxPayload) return this._protocolError(1009, 'wiadomość większa niż 1 MB');
      if (buf.length < off + len) return;
      const payload = buf.subarray(off, off + len);
      this._buf = buf.length === off + len ? Buffer.alloc(0) : buf.subarray(off + len);
      this._onFrame(fin, opcode, Buffer.from(payload));
    }
  }

  _deliver(opcode, data) {
    if (opcode === OP_TEXT) {
      let text;
      try {
        text = utf8.decode(data);
      } catch {
        return this._protocolError(1007, 'nieprawidłowy UTF-8');
      }
      this.emit('message', text, false);
    } else {
      this.emit('message', data, true);
    }
  }

  _onFrame(fin, opcode, payload) {
    switch (opcode) {
      case OP_TEXT:
      case OP_BINARY:
        if (this._frag) return this._protocolError(1002, 'nowa wiadomość w trakcie fragmentacji');
        if (fin) return this._deliver(opcode, payload);
        this._frag = { opcode, parts: [payload], size: payload.length };
        return;
      case OP_CONT: {
        if (!this._frag) return this._protocolError(1002, 'ramka kontynuacji bez początku');
        this._frag.size += payload.length;
        if (this._frag.size > this._maxPayload) return this._protocolError(1009, 'wiadomość większa niż 1 MB');
        this._frag.parts.push(payload);
        if (fin) {
          const { opcode: op, parts } = this._frag;
          this._frag = null;
          this._deliver(op, Buffer.concat(parts));
        }
        return;
      }
      case OP_PING:
        if (this.readyState === 'open') {
          try {
            this._socket.write(encodeClientFrame(OP_PONG, payload));
          } catch {
            /* ignore */
          }
        }
        this.emit('ping', payload);
        return;
      case OP_PONG:
        this.emit('pong', payload);
        return;
      case OP_CLOSE: {
        if (payload.length >= 2) {
          this._closeCode = payload.readUInt16BE(0);
          this._closeReason = payload.subarray(2).toString('utf8');
        } else {
          this._closeCode = 1005;
          this._closeReason = '';
        }
        if (!this._closeSent) {
          this._sendClose(payload.length >= 2 ? this._closeCode : 1000, '');
        }
        this.readyState = 'closing';
        this._socket.end();
        if (!this._closeTimer) {
          this._closeTimer = setTimeout(() => this._socket.destroy(), 1000);
          this._closeTimer.unref?.();
        }
        return;
      }
      default:
        return this._protocolError(1002, `nieznany opcode ${opcode}`);
    }
  }
}

/**
 * Open a WebSocket. Resolves with a client once the 101 handshake is verified.
 */
export function connectWs(url, { rejectUnauthorized = false, timeoutMs = 10000, headers = {}, maxPayload = MAX_PAYLOAD } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(String(url));
    } catch {
      reject(makeError('CONFIG', 'Nieprawidłowy adres WebSocket'));
      return;
    }
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
      reject(makeError('CONFIG', `Nieobsługiwany protokół ${u.protocol}`));
      return;
    }
    const secure = u.protocol === 'wss:';
    const key = crypto.randomBytes(16).toString('base64');
    const opts = {
      method: 'GET',
      hostname: u.hostname.replace(/^\[(.*)\]$/, '$1'),
      port: u.port || (secure ? 443 : 80),
      path: (u.pathname || '/') + u.search,
      agent: false,
      headers: {
        ...headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    };
    if (secure) {
      opts.rejectUnauthorized = rejectUnauthorized;
      opts.servername = /^[\d.]+$|:/.test(opts.hostname) ? undefined : opts.hostname;
    }
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    };
    const req = (secure ? https : http).request(opts);
    const timer = setTimeout(() => {
      fail(makeError('TIMEOUT', `WebSocket: przekroczono czas połączenia z ${u.host} (${timeoutMs} ms)`));
      req.destroy();
    }, timeoutMs);
    req.on('error', (err) => fail(makeError('NET', `WebSocket: brak połączenia z ${u.host} (${err.code || err.message})`, { cause: err })));
    req.on('response', (res) => {
      res.resume();
      fail(makeError('WS_HANDSHAKE', `WebSocket: serwer odpowiedział HTTP ${res.statusCode} zamiast 101`, { status: res.statusCode }));
    });
    req.on('upgrade', (res, socket, head) => {
      if (done) {
        socket.destroy();
        return;
      }
      const accept = res.headers['sec-websocket-accept'];
      const upgrade = String(res.headers.upgrade || '').toLowerCase();
      if (res.statusCode !== 101 || upgrade !== 'websocket' || accept !== wsAcceptKey(key)) {
        socket.destroy();
        fail(makeError('WS_HANDSHAKE', 'WebSocket: nieprawidłowa odpowiedź na handshake'));
        return;
      }
      done = true;
      clearTimeout(timer);
      resolve(new WsClient(socket, head, { maxPayload }));
    });
    req.end();
  });
}
