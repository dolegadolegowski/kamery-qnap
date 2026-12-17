// Minimal in-process MQTT 3.1.1 broker for tests. Binds 127.0.0.1:0 only.
//
//   const broker = await startMockMqtt({
//     username: null, password: null,   // set both to require these credentials (CONNACK rc 4 otherwise)
//     subackCode: 0,                    // 0x80 -> refuse every subscription
//   });
//   broker.url ('mqtt://127.0.0.1:<port>'), broker.port
//   broker.connects      [{ clientId, username, password, keepalive, cleanSession, protocol, level, accepted, at }]
//   broker.subscriptions [{ clientId, topic, qos }]
//   broker.pings         number of PINGREQ received
//   broker.disconnects   number of DISCONNECT packets received
//   broker.clientCount() connected clients that completed CONNECT
//   broker.publish(topic, payload, { retain=false, qos=0 })  route to matching subscribers
//                        (retain:true also stores it and delivers it, flagged RETAIN, on new subscriptions)
//   broker.dropClients() destroy every client socket (to test reconnect)
//   broker.setCredentials(username, password)
//   await broker.close()
//
// Topic filters support "+" and "#" wildcards. QoS 0 only (QoS 1 publishes are acknowledged).

import net from 'node:net';
import { closeServer, trackSockets } from './util.js';

function encLen(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

function pkt(type, flags, body = Buffer.alloc(0)) {
  return Buffer.concat([Buffer.from([(type << 4) | flags]), encLen(body.length), body]);
}

function str(s) {
  const b = Buffer.from(String(s));
  const l = Buffer.alloc(2);
  l.writeUInt16BE(b.length);
  return Buffer.concat([l, b]);
}

export function topicMatches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

export async function startMockMqtt(options = {}) {
  const cfg = { username: null, password: null, subackCode: 0, ...options };
  const clients = new Set();
  const connects = [];
  const subscriptions = [];
  const retained = new Map();
  const counters = { pings: 0, disconnects: 0 };

  const server = net.createServer((sock) => {
    const client = { sock, clientId: null, connected: false, subs: [] };
    clients.add(client);
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('close', () => clients.delete(client));
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        let mult = 1;
        let len = 0;
        let i = 1;
        let done = false;
        for (; i < 5 && i < buf.length; i++) {
          len += (buf[i] & 0x7f) * mult;
          mult *= 128;
          if (!(buf[i] & 0x80)) {
            done = true;
            break;
          }
        }
        if (!done) return;
        const start = i + 1;
        if (buf.length < start + len) return;
        const type = buf[0] >> 4;
        const flags = buf[0] & 0x0f;
        const body = buf.subarray(start, start + len);
        buf = buf.subarray(start + len);
        handle(client, type, flags, Buffer.from(body));
      }
    });
  });

  function readStr(b, off) {
    const l = b.readUInt16BE(off);
    return [b.subarray(off + 2, off + 2 + l).toString('utf8'), off + 2 + l];
  }

  function deliver(client, topic, payload, retain) {
    const body = Buffer.concat([str(topic), Buffer.from(payload)]);
    client.sock.write(pkt(3, retain ? 1 : 0, body));
  }

  function handle(client, type, flags, body) {
    switch (type) {
      case 1: {
        // CONNECT
        let off = 0;
        let protocol;
        [protocol, off] = readStr(body, off);
        const level = body[off++];
        const cf = body[off++];
        const keepalive = body.readUInt16BE(off);
        off += 2;
        let clientId;
        [clientId, off] = readStr(body, off);
        let username = null;
        let password = null;
        if (cf & 0x80) [username, off] = readStr(body, off);
        if (cf & 0x40) [password, off] = readStr(body, off);
        let rc = 0;
        if (protocol !== 'MQTT' || level !== 4) rc = 1;
        else if (cfg.username !== null && (username !== cfg.username || password !== cfg.password)) rc = 4;
        connects.push({ clientId, username, password, keepalive, cleanSession: !!(cf & 0x02), protocol, level, accepted: rc === 0, at: Date.now() });
        client.sock.write(pkt(2, 0, Buffer.from([0, rc])));
        if (rc !== 0) {
          client.sock.end();
          return;
        }
        client.clientId = clientId;
        client.connected = true;
        return;
      }
      case 8: {
        // SUBSCRIBE
        const pid = body.readUInt16BE(0);
        let off = 2;
        const codes = [];
        const newSubs = [];
        while (off < body.length) {
          let topic;
          [topic, off] = readStr(body, off);
          const qos = body[off++];
          subscriptions.push({ clientId: client.clientId, topic, qos });
          if (cfg.subackCode === 0x80) codes.push(0x80);
          else {
            client.subs.push(topic);
            newSubs.push(topic);
            codes.push(0);
          }
        }
        client.sock.write(pkt(9, 0, Buffer.concat([Buffer.from([pid >> 8, pid & 0xff]), Buffer.from(codes)])));
        for (const [t, p] of retained) {
          if (newSubs.some((f) => topicMatches(f, t))) deliver(client, t, p, true);
        }
        return;
      }
      case 3: {
        // PUBLISH from a client
        const qos = (flags >> 1) & 3;
        let off = 0;
        let topic;
        [topic, off] = readStr(body, off);
        if (qos > 0) {
          const pid = body.readUInt16BE(off);
          off += 2;
          client.sock.write(pkt(4, 0, Buffer.from([pid >> 8, pid & 0xff])));
        }
        api.publish(topic, body.subarray(off), { retain: !!(flags & 1) });
        return;
      }
      case 12:
        counters.pings++;
        client.sock.write(pkt(13, 0));
        return;
      case 14:
        counters.disconnects++;
        client.sock.end();
        return;
      default:
    }
  }

  const sockets = trackSockets(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const api = {
    port,
    url: `mqtt://127.0.0.1:${port}`,
    connects,
    subscriptions,
    get pings() {
      return counters.pings;
    },
    get disconnects() {
      return counters.disconnects;
    },
    clientCount() {
      return [...clients].filter((c) => c.connected).length;
    },
    publish(topic, payload, { retain = false } = {}) {
      const p = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
      if (retain) retained.set(topic, p);
      let n = 0;
      for (const c of clients) {
        if (c.connected && c.subs.some((f) => topicMatches(f, topic))) {
          deliver(c, topic, p, false);
          n++;
        }
      }
      return n;
    },
    dropClients() {
      for (const c of clients) c.sock.destroy();
    },
    setCredentials(username, password) {
      cfg.username = username;
      cfg.password = password;
    },
    close() {
      return closeServer(server, sockets);
    },
  };
  return api;
}
