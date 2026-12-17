// log.js shared sink tap and LogRing (DESIGN.md §13.2.5): every line of a logger tree reaches the
// tap (children share it, the level filter applies), lines are redacted, the ring keeps the last
// 2000 lines with contiguous sequence numbers, `after` is exclusive, an old cursor gives gap:true,
// a cursor from an earlier process gives reset, and secrets registered later are masked on read.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, LogRing, registerSecret, memoryLogger } from '../src/log.js';

test('a tap sees every line of the logger tree (children included), redacted, after the level filter', () => {
  const lines = [];
  const log = createLogger({ level: 'info', name: '', sink: (l) => lines.push(l) });
  const seen = [];
  const off = log.addTap((e) => seen.push(e));
  const child = log.child('http').child('x');
  registerSecret('tap-secret-value-123');
  log.info('start %s', 'ok');
  child.warn('url rtsp://user:pa55word@10.0.0.1/stream and tap-secret-value-123');
  log.debug('not shown at info');
  assert.equal(lines.length, 2, 'the sink still gets its lines');
  assert.equal(seen.length, 2);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['at', 'level', 'msg', 'name']);
  assert.equal(seen[0].level, 'info');
  assert.equal(seen[0].name, '');
  assert.equal(seen[0].msg, 'start ok');
  assert.equal(seen[1].name, 'http:x');
  assert.equal(seen[1].level, 'warn');
  assert.ok(!seen[1].msg.includes('pa55word') && !seen[1].msg.includes('tap-secret-value-123'), seen[1].msg);
  assert.ok(Number.isFinite(seen[0].at));
  off();
  log.info('after off');
  assert.equal(seen.length, 2);
  // a throwing tap never breaks logging
  const off2 = log.addTap(() => {
    throw new Error('boom');
  });
  log.info('still logs');
  assert.equal(lines.length, 4);
  off2();
  assert.throws(() => log.addTap('nope'), TypeError);
});

test('memoryLogger and silentLog keep working with taps', () => {
  const m = memoryLogger('debug');
  const ring = new LogRing(10);
  m.addTap((e) => ring.push(e));
  m.child('a').debug('one');
  assert.equal(m.lines.length, 1);
  assert.equal(ring.read().lines[0].msg, 'one');
});

test('LogRing: sequence numbers, after is exclusive, limit, more, last cursor', () => {
  const r = new LogRing(2000);
  assert.deepEqual(r.read(), { lines: [], last: 0, gap: false, more: false, newest: 0, boot: r.boot });
  for (let i = 1; i <= 5; i++) r.push({ at: 1000 + i, level: 'info', name: 'n', msg: `m${i}` });
  const all = r.read();
  assert.deepEqual(all.lines.map((l) => l.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(all.lines[0], { seq: 1, at: 1001, level: 'info', name: 'n', msg: 'm1' });
  assert.equal(all.last, 5);
  assert.equal(all.gap, false);
  assert.equal(all.more, false);
  const page = r.read({ after: 1, limit: 2 });
  assert.deepEqual(page.lines.map((l) => l.msg), ['m2', 'm3']);
  assert.equal(page.last, 3);
  assert.equal(page.more, true);
  const rest = r.read({ after: page.last, limit: 100 });
  assert.deepEqual(rest.lines.map((l) => l.seq), [4, 5]);
  const none = r.read({ after: 5 });
  assert.deepEqual(none.lines, []);
  assert.equal(none.last, 5);
  assert.equal(none.gap, false);
  assert.match(r.boot, /^[0-9a-f]{8}$/);
});

test('LogRing keeps the last 2000 lines; an older cursor gets the oldest lines with gap:true', () => {
  const r = new LogRing(2000);
  for (let i = 1; i <= 2500; i++) r.push({ msg: `line ${i}` });
  assert.equal(r.size, 2000);
  assert.equal(r.lastSeq, 2500);
  const g = r.read({ after: 10, limit: 3 });
  assert.equal(g.gap, true);
  assert.deepEqual(g.lines.map((l) => l.seq), [501, 502, 503]);
  assert.equal(g.lines[0].msg, 'line 501');
  // exactly at the edge: no gap
  const edge = r.read({ after: 500, limit: 1 });
  assert.equal(edge.gap, false);
  assert.equal(edge.lines[0].seq, 501);
  // limit is capped by the capacity, and 1000 lines come back for limit 1000
  assert.equal(r.read({ after: 500, limit: 1000 }).lines.length, 1000);
  const tail = r.read({ after: 2499 });
  assert.deepEqual(tail.lines.map((l) => l.msg), ['line 2500']);
});

test('LogRing: a cursor newer than the buffer (earlier hub process) resets to the oldest line', () => {
  const r = new LogRing(100);
  r.push({ msg: 'a' });
  r.push({ msg: 'b' });
  const x = r.read({ after: 999 });
  assert.equal(x.gap, true);
  assert.equal(x.reset, true);
  assert.deepEqual(x.lines.map((l) => l.msg), ['a', 'b']);
  assert.equal(x.last, 2);
});

test('LogRing re-redacts on read (a secret registered after the line was logged) and caps long lines', () => {
  const r = new LogRing(10);
  r.push({ msg: 'later-registered-secret-xyz in a line' });
  registerSecret('later-registered-secret-xyz');
  assert.equal(r.read().lines[0].msg, '*** in a line');
  r.push({ msg: 'x'.repeat(10000) });
  assert.ok(r.read({ after: 1 }).lines[0].msg.length <= 4001);
});
