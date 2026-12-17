import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { TsFanout, isPatStart, TS_PACKET, MAX_CLIENT_BUFFER } from '../src/mosaic/ts-fanout.js';

/** One TS packet: PID, payload_unit_start flag, continuity counter and a fill byte. */
function packet(pid, pusi, seq) {
  const p = Buffer.alloc(TS_PACKET, 0xaa);
  p[0] = 0x47;
  p[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f);
  p[2] = pid & 0xff;
  p[3] = 0x10 | (seq & 0x0f);
  p.writeUInt32BE(seq, 4); // makes every packet unique
  return p;
}

/** PAT(pusi) PMT video×n, repeated; plus a PAT continuation (pid 0 without pusi) to tempt the matcher. */
function makeStream(groups = 4, videoPerGroup = 5) {
  const pkts = [];
  let seq = 0;
  pkts.push(packet(0x100, true, seq++)); // video before the first PAT
  pkts.push(packet(0x000, false, seq++)); // PID 0 but no payload_unit_start
  for (let g = 0; g < groups; g++) {
    pkts.push(packet(0x000, true, seq++));
    pkts.push(packet(0x1000, true, seq++));
    for (let v = 0; v < videoPerGroup; v++) pkts.push(packet(0x100, v === 0, seq++));
  }
  return pkts;
}

class FakeRes extends EventEmitter {
  constructor({ writableLength = 0 } = {}) {
    super();
    this.chunks = [];
    this.writableLength = writableLength;
    this.destroyed = false;
    this.writableEnded = false;
    this.grow = 0;
  }
  write(b) {
    this.chunks.push(Buffer.from(b));
    this.writableLength += this.grow;
    return true;
  }
  end() {
    this.writableEnded = true;
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
  data() {
    return Buffer.concat(this.chunks);
  }
}

function packetsOf(buf) {
  assert.equal(buf.length % TS_PACKET, 0, 'output must be packet aligned');
  const out = [];
  for (let i = 0; i < buf.length; i += TS_PACKET) {
    assert.equal(buf[i], 0x47, `sync byte at ${i}`);
    out.push(buf.subarray(i, i + TS_PACKET));
  }
  return out;
}

test('isPatStart', () => {
  assert.ok(isPatStart(packet(0, true, 1)));
  assert.ok(!isPatStart(packet(0, false, 1)));
  assert.ok(!isPatStart(packet(0x100, true, 1)));
});

test('keeps 188-byte alignment across arbitrary chunk boundaries and starts at a PAT', () => {
  const pkts = makeStream();
  const stream = Buffer.concat(pkts);
  const f = new TsFanout();
  const res = new FakeRes();
  f.addClient(res);
  // irregular chunking, including 1-byte chunks and chunks spanning several packets
  const sizes = [1, 2, 187, 188, 189, 50, 400, 3, 1000, 7];
  let off = 0;
  let k = 0;
  while (off < stream.length) {
    const n = Math.min(sizes[k++ % sizes.length], stream.length - off);
    f.push(stream.subarray(off, off + n));
    off += n;
  }
  const got = packetsOf(res.data());
  const firstPat = pkts.findIndex((p) => isPatStart(p));
  assert.equal(firstPat, 2);
  assert.equal(got.length, pkts.length - firstPat);
  got.forEach((p, i) => assert.ok(p.equals(pkts[firstPat + i]), `packet ${i} differs`));
  assert.ok(isPatStart(got[0]));
});

test('a client joining mid-stream starts at the next PAT with payload_unit_start', () => {
  const pkts = makeStream(3, 4);
  const f = new TsFanout();
  const early = new FakeRes();
  f.addClient(early);
  // the first PAT (index 2) has already gone out when the late client joins
  f.push(Buffer.concat(pkts.slice(0, 5)));
  const rest = Buffer.concat(pkts.slice(5));
  f.push(rest.subarray(0, 300)); // packet 5 and part of packet 6
  const late = new FakeRes();
  f.addClient(late);
  f.push(rest.subarray(300));
  const lateGot = packetsOf(late.data());
  assert.ok(isPatStart(lateGot[0]));
  // the join point is inside packet 6, so the next PAT is the second group's (index 8)
  const nextPat = pkts.findIndex((p, i) => i >= 6 && isPatStart(p));
  assert.equal(nextPat, 8);
  assert.equal(lateGot.length, pkts.length - nextPat);
  assert.ok(lateGot[0].equals(pkts[nextPat]));
  assert.equal(packetsOf(early.data()).length, pkts.length - 2);
});

test('resyncs on the 0x47 sync byte after garbage', () => {
  const pkts = makeStream(2, 3);
  const parts = [];
  parts.push(Buffer.from([0x01, 0x47, 0x02, 0x03])); // leading junk with a fake sync byte
  pkts.forEach((p, i) => {
    parts.push(p);
    if (i === 3) parts.push(Buffer.from([0x00, 0x47, 0x11, 0x47, 0x47])); // junk between packets
    if (i === 6) parts.push(Buffer.alloc(13, 0x99));
  });
  const f = new TsFanout();
  const res = new FakeRes();
  f.addClient(res);
  f.push(Buffer.concat(parts));
  const got = packetsOf(res.data());
  const expected = pkts.slice(2);
  assert.equal(got.length, expected.length);
  got.forEach((p, i) => assert.ok(p.equals(expected[i]), `packet ${i}`));
  assert.ok(f.stats.resyncs >= 3);
});

test('resync also works when the garbage arrives in separate chunks', () => {
  const pkts = makeStream(3, 3);
  const f = new TsFanout();
  const res = new FakeRes();
  f.addClient(res);
  for (let i = 0; i < pkts.length; i++) {
    f.push(pkts[i].subarray(0, 100));
    f.push(pkts[i].subarray(100));
    if (i === 4) f.push(Buffer.from([1, 2, 3, 4, 5, 6, 7]));
  }
  const got = packetsOf(res.data());
  // every emitted packet is an intact original packet, in order; at most one is lost per junk insertion
  let j = 0;
  for (const p of got) {
    while (j < pkts.length && !pkts[j].equals(p)) j++;
    assert.ok(j < pkts.length, 'output packet not found in input order');
    j++;
  }
  assert.ok(got.length >= pkts.length - 2 - 1);
});

test('slow clients over 4 MB are destroyed; others keep receiving', () => {
  assert.equal(MAX_CLIENT_BUFFER, 4 * 1024 * 1024);
  const f = new TsFanout();
  const counts = [];
  f.on('clients', (n) => counts.push(n));
  const slow = new FakeRes({ writableLength: MAX_CLIENT_BUFFER - 1000 });
  slow.grow = 2000;
  const fast = new FakeRes();
  f.addClient(slow);
  f.addClient(fast);
  assert.equal(f.clientCount(), 2);
  const pkts = makeStream(1, 2);
  f.push(Buffer.concat(pkts));
  assert.ok(slow.destroyed);
  assert.equal(f.clientCount(), 1);
  f.push(Buffer.concat(makeStream(1, 2)));
  assert.ok(!fast.destroyed);
  assert.equal(packetsOf(fast.data()).length, pkts.length - 2 + pkts.length);
  assert.deepEqual(counts, [1, 2, 1]);
  assert.equal(f.stats.dropped, 1);
});

test('unsubscribe, close event and closeAll', () => {
  const f = new TsFanout();
  const a = new FakeRes();
  const b = new FakeRes();
  const c = new FakeRes();
  const unsubA = f.addClient(a);
  f.addClient(b);
  f.addClient(c);
  unsubA();
  unsubA(); // idempotent
  assert.equal(f.clientCount(), 2);
  b.emit('close');
  assert.equal(f.clientCount(), 1);
  f.push(Buffer.concat(makeStream(1, 1)));
  assert.equal(a.chunks.length, 0);
  assert.equal(b.chunks.length, 0);
  assert.ok(c.chunks.length > 0);
  f.closeAll();
  assert.equal(f.clientCount(), 0);
  assert.ok(c.writableEnded);
});

test('works with a real HTTP response (chunked)', { timeout: 5000 }, async () => {
  const f = new TsFanout();
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    res.flushHeaders();
    f.addClient(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const received = await new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/live.ts' }, (res) => {
          const chunks = [];
          let total = 0;
          res.on('data', (c) => {
            chunks.push(c);
            total += c.length;
            if (total >= TS_PACKET * 5) {
              res.destroy();
              resolve(Buffer.concat(chunks));
            }
          });
          res.on('error', () => {});
          const pkts = makeStream(2, 4);
          const timer = setInterval(() => {
            if (f.clientCount() > 0) {
              clearInterval(timer);
              f.push(Buffer.concat(pkts));
            }
          }, 5);
        })
        .on('error', reject);
    });
    assert.ok(isPatStart(received, 0));
    for (let i = 0; i < 5; i++) assert.equal(received[i * TS_PACKET], 0x47, `sync byte of packet ${i}`);
  } finally {
    f.closeAll();
    await new Promise((r) => server.close(r));
  }
});
