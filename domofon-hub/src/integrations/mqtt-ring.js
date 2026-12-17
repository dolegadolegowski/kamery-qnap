// Minimal MQTT 3.1.1 subscriber used as a doorbell source. Contract: DESIGN.md §5.5.
//
//   new MqttRingSource({ url, username, password, topic, match, keepaliveSec?, backoffMs?, clientId? }, { log })
//     start(), stop() -> Promise, state() -> { type:'mqtt', state, lastStatus, error }
//     events: 'ring' { source:'mqtt', topic, payload, at }, 'state' (state object)
//
// CONNECT (clean session, keepalive 30 s) -> CONNACK -> SUBSCRIBE QoS 0 on `topic` (wildcards are
// allowed) -> SUBACK; PINGREQ every keepalive. Every PUBLISH whose payload matches
// new RegExp(match, 'i') emits 'ring'. Messages delivered with the RETAIN flag (old state replayed
// on subscribe) are ignored. Reconnects with backoff 1, 2, 5, 10, 30 s; the backoff resets after a
// successful SUBACK. mqtt:// (and tcp://) use node:net, mqtts:// uses node:tls.
// state: 'stopped' (not started), 'connecting', 'running', 'error'.

import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { safeLog } from './digest.js';

export const MQTT_BACKOFF_MS = Object.freeze([1000, 2000, 5000, 10000, 30000]);
const MAX_PACKET = 1024 * 1024;

const T = { CONNECT: 1, CONNACK: 2, PUBLISH: 3, PUBACK: 4, PUBREC: 5, PUBREL: 6, PUBCOMP: 7, SUBSCRIBE: 8, SUBACK: 9, PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14 };

const CONNACK_ERRORS = {
  1: 'nieobsługiwana wersja protokołu',
  2: 'odrzucony identyfikator klienta',
  3: 'broker niedostępny',
  4: 'błędny login lub hasło',
  5: 'brak autoryzacji',
};

export function encodeRemainingLength(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

function str(s) {
  const b = Buffer.from(String(s), 'utf8');
  const len = Buffer.allocUnsafe(2);
  len.writeUInt16BE(b.length, 0);
  return Buffer.concat([len, b]);
}

export function packet(type, flags, body) {
  const b = body || Buffer.alloc(0);
  return Buffer.concat([Buffer.from([(type << 4) | (flags & 0x0f)]), encodeRemainingLength(b.length), b]);
}

export function buildConnect({ clientId, username, password, keepaliveSec = 30 }) {
  let flags = 0x02; // clean session
  if (username) {
    flags |= 0x80;
    if (password !== undefined && password !== null) flags |= 0x40;
  }
  const vh = Buffer.concat([str('MQTT'), Buffer.from([0x04, flags, (keepaliveSec >> 8) & 0xff, keepaliveSec & 0xff])]);
  const parts = [vh, str(clientId)];
  if (username) {
    parts.push(str(username));
    if (password !== undefined && password !== null) parts.push(str(password));
  }
  return packet(T.CONNECT, 0, Buffer.concat(parts));
}

export function buildSubscribe(packetId, topic, qos = 0) {
  const id = Buffer.allocUnsafe(2);
  id.writeUInt16BE(packetId, 0);
  return packet(T.SUBSCRIBE, 0x02, Buffer.concat([id, str(topic), Buffer.from([qos & 0x03])]));
}

/** Incremental MQTT packet reader: push(chunk) -> [{type, flags, body}] (throws on protocol errors). */
export class PacketReader {
  constructor(maxPacket = MAX_PACKET) {
    this.buf = Buffer.alloc(0);
    this.maxPacket = maxPacket;
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out = [];
    for (;;) {
      if (this.buf.length < 2) break;
      let mult = 1;
      let len = 0;
      let i = 1;
      let complete = false;
      for (; i < 5 && i < this.buf.length; i++) {
        const b = this.buf[i];
        len += (b & 0x7f) * mult;
        mult *= 128;
        if ((b & 0x80) === 0) {
          complete = true;
          break;
        }
      }
      if (!complete) {
        if (i >= 5) throw new Error('nieprawidłowa długość pakietu MQTT');
        break;
      }
      if (len > this.maxPacket) throw new Error('pakiet MQTT zbyt duży');
      const start = i + 1;
      if (this.buf.length < start + len) break;
      out.push({ type: this.buf[0] >> 4, flags: this.buf[0] & 0x0f, body: Buffer.from(this.buf.subarray(start, start + len)) });
      this.buf = this.buf.subarray(start + len);
    }
    return out;
  }
}

export class MqttRingSource extends EventEmitter {
  constructor(opts = {}, { log } = {}) {
    super();
    this.opts = {
      url: opts.url || '',
      username: opts.username || null,
      password: opts.password ?? null,
      topic: opts.topic || '',
      match: opts.match === undefined || opts.match === null ? 'ring' : String(opts.match),
      keepaliveSec: Number(opts.keepaliveSec) > 0 ? Math.min(65535, Math.round(Number(opts.keepaliveSec))) : 30,
      clientId: opts.clientId || `domofon-${crypto.randomBytes(4).toString('hex')}`,
      connectTimeoutMs: opts.connectTimeoutMs || 10000,
    };
    this.backoffMs = Array.isArray(opts.backoffMs) && opts.backoffMs.length ? opts.backoffMs.slice() : MQTT_BACKOFF_MS.slice();
    this.log = safeLog(log);
    this._state = 'stopped';
    this._lastStatus = null;
    this._error = null;
    this._running = false;
    this._sock = null;
    this._backoffIdx = 0;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._connectTimer = null;
    this._packetId = 0;
    this._regex = null;
    this._configError = null;
    try {
      this._regex = new RegExp(this.opts.match, 'i');
    } catch (err) {
      this._configError = `Nieprawidłowe wyrażenie match: ${err.message}`;
    }
    if (!this._configError) {
      try {
        const u = new URL(this.opts.url);
        if (!['mqtt:', 'tcp:', 'mqtts:', 'ssl:', 'tls:'].includes(u.protocol)) {
          this._configError = `Nieobsługiwany protokół MQTT: ${u.protocol}`;
        } else {
          const secure = u.protocol !== 'mqtt:' && u.protocol !== 'tcp:';
          this._target = {
            host: u.hostname.replace(/^\[(.*)\]$/, '$1'),
            port: Number(u.port) || (secure ? 8883 : 1883),
            secure,
          };
          if (!this.opts.username && u.username) {
            this.opts.username = decodeURIComponent(u.username);
            if (u.password) this.opts.password = decodeURIComponent(u.password);
          }
        }
      } catch {
        this._configError = 'Nieprawidłowy adres brokera MQTT (ring.sources[].url)';
      }
    }
    if (!this._configError && !this.opts.topic) this._configError = 'Brak tematu MQTT (ring.sources[].topic)';
  }

  get type() {
    return 'mqtt';
  }

  state() {
    return { type: 'mqtt', state: this._state, lastStatus: this._lastStatus, error: this._error };
  }

  _setState(s, error) {
    const changed = this._state !== s || (error !== undefined && error !== this._error);
    this._state = s;
    if (error !== undefined) this._error = error;
    if (changed) this._emitSafe('state', this.state());
  }

  _emitSafe(ev, payload) {
    try {
      this.emit(ev, payload);
    } catch (err) {
      this.log.error(`MQTT: błąd obsługi zdarzenia ${ev}: ${err && err.message}`);
    }
  }

  start() {
    if (this._running) return;
    if (this._configError) {
      this._setState('error', this._configError);
      return;
    }
    this._running = true;
    this._backoffIdx = 0;
    this._connect();
  }

  stop() {
    this._running = false;
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this._clearConnTimers();
    const sock = this._sock;
    this._sock = null;
    this._setState('stopped', null);
    if (!sock || sock.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        sock.destroy();
        resolve();
      }, 500);
      sock.once('close', () => {
        clearTimeout(t);
        resolve();
      });
      try {
        sock.end(packet(T.DISCONNECT, 0));
      } catch {
        sock.destroy();
      }
    });
  }

  _clearConnTimers() {
    clearInterval(this._pingTimer);
    this._pingTimer = null;
    clearTimeout(this._connectTimer);
    this._connectTimer = null;
  }

  _connect() {
    if (!this._running) return;
    this._setState('connecting');
    const { host, port, secure } = this._target;
    const reader = new PacketReader();
    const sock = secure
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false })
      : net.connect({ host, port });
    this._sock = sock;
    sock.setNoDelay(true);
    let failure = null;
    this._lastRx = Date.now();
    this._connectTimer = setTimeout(() => {
      failure = 'przekroczono czas połączenia z brokerem MQTT';
      sock.destroy();
    }, this.opts.connectTimeoutMs);

    sock.on(secure ? 'secureConnect' : 'connect', () => {
      sock.write(
        buildConnect({
          clientId: this.opts.clientId,
          username: this.opts.username,
          password: this.opts.password,
          keepaliveSec: this.opts.keepaliveSec,
        }),
      );
    });
    sock.on('data', (chunk) => {
      if (this._sock !== sock) return;
      this._lastRx = Date.now();
      let packets;
      try {
        packets = reader.push(chunk);
      } catch (err) {
        failure = err.message;
        sock.destroy();
        return;
      }
      for (const p of packets) {
        const why = this._onPacket(sock, p);
        if (why) {
          failure = why;
          sock.destroy();
          return;
        }
      }
    });
    sock.on('error', (err) => {
      if (!failure) failure = `${err.code || err.message}`;
    });
    sock.on('close', () => {
      if (this._sock === sock) this._sock = null;
      else if (this._sock !== null) return; // a newer connection owns the state
      this._clearConnTimers();
      if (!this._running) return;
      const delay = this.backoffMs[Math.min(this._backoffIdx, this.backoffMs.length - 1)];
      this._backoffIdx++;
      const msg = `MQTT: ${failure || 'połączenie zamknięte'} – ponowienie za ${Math.round(delay / 100) / 10} s`;
      this.log.warn(msg);
      this._setState('error', msg);
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        this._connect();
      }, delay);
    });
  }

  /** Handle one packet. Returns a failure reason string to drop the connection, or null. */
  _onPacket(sock, { type, flags, body }) {
    switch (type) {
      case T.CONNACK: {
        const rc = body.length >= 2 ? body[1] : 255;
        if (rc !== 0) return `broker odrzucił połączenie (${CONNACK_ERRORS[rc] || `kod ${rc}`})`;
        this._packetId = (this._packetId % 65535) + 1;
        sock.write(buildSubscribe(this._packetId, this.opts.topic, 0));
        return null;
      }
      case T.SUBACK: {
        const rc = body.length >= 3 ? body[2] : 0x80;
        if (rc === 0x80) return `broker odrzucił subskrypcję tematu ${this.opts.topic}`;
        clearTimeout(this._connectTimer);
        this._connectTimer = null;
        this._backoffIdx = 0;
        this._setState('running', null);
        this.log.info(`MQTT: subskrypcja ${this.opts.topic}`);
        clearInterval(this._pingTimer);
        const ka = this.opts.keepaliveSec * 1000;
        this._pingTimer = setInterval(() => {
          if (Date.now() - this._lastRx > ka * 1.5 + 1000) {
            sock.destroy(new Error('brak odpowiedzi brokera (keepalive)'));
            return;
          }
          try {
            sock.write(packet(T.PINGREQ, 0));
          } catch {
            /* closed */
          }
        }, ka);
        return null;
      }
      case T.PUBLISH: {
        const qos = (flags >> 1) & 0x03;
        const retain = (flags & 0x01) === 1;
        if (body.length < 2) return 'nieprawidłowy pakiet PUBLISH';
        const tlen = body.readUInt16BE(0);
        if (body.length < 2 + tlen) return 'nieprawidłowy pakiet PUBLISH';
        const topic = body.subarray(2, 2 + tlen).toString('utf8');
        let off = 2 + tlen;
        let pid = null;
        if (qos > 0) {
          if (body.length < off + 2) return 'nieprawidłowy pakiet PUBLISH';
          pid = body.readUInt16BE(off);
          off += 2;
        }
        const text = body.subarray(off).toString('utf8');
        if (qos === 1) sock.write(packet(T.PUBACK, 0, Buffer.from([pid >> 8, pid & 0xff])));
        else if (qos === 2) sock.write(packet(T.PUBREC, 0, Buffer.from([pid >> 8, pid & 0xff])));
        if (retain) {
          this.log.debug(`MQTT: pominięto zachowaną wiadomość z ${topic}`);
          return null;
        }
        this._lastStatus = text.length > 200 ? text.slice(0, 200) + '…' : text;
        if (this._regex && this._regex.test(text)) {
          this.log.info(`MQTT: dzwonek (${topic})`);
          this._emitSafe('ring', { source: 'mqtt', topic, payload: this._lastStatus, at: Date.now() });
        }
        this._emitSafe('state', this.state());
        return null;
      }
      case T.PUBREL:
        if (body.length >= 2) sock.write(packet(T.PUBCOMP, 0, body.subarray(0, 2)));
        return null;
      case T.PINGRESP:
      case T.PUBACK:
      case T.PUBCOMP:
        return null;
      default:
        return null;
    }
  }
}
