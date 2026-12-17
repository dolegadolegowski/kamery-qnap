// PairingManager (DESIGN.md §12.2): codes, limits, expiry, approve/reject, token handed out once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PairingManager, cleanPairName } from '../src/core/pairing.js';
import { ClientRegistry } from '../src/core/clients.js';
import { normalizeConfig } from '../src/config.js';
import { createBus } from '../src/events.js';
import { memoryLogger } from '../src/log.js';

const ADMIN = 'pairing-test-admin-token-0123456789';

function setup(timing = {}) {
  const cfg = normalizeConfig({
    server: { token: ADMIN },
    cameras: [{ url: '' }, { url: '' }, { url: '' }],
    door: { type: 'none' },
    gate: { type: 'none' },
    ring: { sources: [{ type: 'webhook' }] },
  });
  const clients = new ClientRegistry({ cfg });
  const bus = createBus();
  const events = [];
  bus.on('pair-request', (e) => events.push(['request', e]));
  bus.on('pair-update', (e) => events.push(['update', e]));
  const log = memoryLogger('debug');
  const p = new PairingManager({ clients, bus, log, timing: { sweepMs: 20, ...timing } });
  return { p, clients, bus, events, log };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('cleanPairName: trimmed, control characters stripped, 1–40 characters', () => {
  assert.equal(cleanPairName('  Salon TV  '), 'Salon TV');
  assert.equal(cleanPairName('Sa\u0000lon\u001b[31m\n'), 'Salon[31m');
  assert.equal(cleanPairName('x'.repeat(40)), 'x'.repeat(40));
  assert.equal(cleanPairName('x'.repeat(41)), null);
  assert.equal(cleanPairName('   '), null);
  assert.equal(cleanPairName('\u0007'), null);
  assert.equal(cleanPairName(42), null);
  assert.equal(cleanPairName('Żółć – Google TV'), 'Żółć – Google TV');
});

test('cleanPairName: bidi overrides, zero-width and other format characters are stripped', () => {
  assert.equal(cleanPairName('<img src=x onerror=alert(1)>\u202eevil'), '<img src=x onerror=alert(1)>evil');
  assert.equal(cleanPairName('Sam\u200bsung\u200d TV\u2066\u2069\ufeff'), 'Samsung TV');
  assert.equal(cleanPairName('A\u2028B\u00adC'), 'ABC');
  assert.equal(cleanPairName('\u202e\u200b'), null, 'nothing visible left');
});

test('one pending request per IP: a new one replaces the old; one host cannot fill the queue', async (t) => {
  const { p, events } = setup({ ipIntervalMs: 30 });
  t.after(() => p.stop());
  const a = p.request({ name: 'Telewizor', kind: 'tizen', ip: '203.0.113.7' });
  for (let i = 0; i < 8; i++) {
    await sleep(40);
    assert.equal(p.request({ name: `Spam ${i}`, kind: 'web', ip: '203.0.113.7' }).ok, true);
  }
  assert.equal(p.pending().length, 1, 'still one slot for that host');
  assert.equal(p.pending()[0].name, 'Spam 7');
  assert.deepEqual(p.status(a.requestId), { ok: true, body: { state: 'expired' } });
  assert.ok(events.some(([k, e]) => k === 'update' && e.requestId === a.requestId && e.state === 'expired'));
  // a legitimate device on another address still gets in
  assert.equal(p.request({ name: 'Google TV', kind: 'android-tv', ip: '203.0.113.8' }).ok, true);
  assert.equal(p.pending().length, 2);
});

test('cleanPairName: names that look like a pairing code are refused, model numbers are fine', () => {
  for (const n of ['Telewizor salon – kod 482913', 'TV 482 913', 'TV 48-29-13', 'kod: 4.8.2.9.1.3', '123456', 'Model 1234 5678']) {
    assert.equal(cleanPairName(n), null, n);
  }
  for (const n of ['Samsung UE50AU7100', 'Philips 2021 PUS1234', 'Android TV – Sony KD-55X80K', 'Xiaomi MiTV 4S 65"', 'Pokój 12345']) {
    assert.equal(cleanPairName(n), n, n);
  }
});

test('shared loopback (127.0.0.1, ::1): a new request never cancels another one; the cap still applies', async (t) => {
  const { p } = setup({ ipIntervalMs: 0, maxPending: 3 });
  t.after(() => p.stop());
  const bridge = p.request({ name: 'Portal Usług', kind: 'web', ip: '127.0.0.1' });
  const other = p.request({ name: 'Portal Usług', kind: 'web', ip: '127.0.0.1' });
  assert.equal(other.ok, true);
  assert.deepEqual(p.status(bridge.requestId), { ok: true, body: { state: 'pending' } }, 'the first request survives');
  assert.equal(p.request({ name: 'x', kind: 'web', ip: '::1' }).ok, true);
  assert.equal(p.request({ name: 'y', kind: 'web', ip: '127.0.0.1' }).error, 'too-many-pending');
  assert.equal(p.approve({ code: bridge.code }).ok, true, 'the code the admin types still works');
});

test('approve with requestId + code: the typed code must match', (t) => {
  const { p } = setup();
  t.after(() => p.stop());
  const r = p.request({ name: 'Google TV', kind: 'android-tv', ip: '203.0.113.9' });
  const wrong = r.code === '000000' ? '000001' : '000000';
  assert.deepEqual(p.approve({ requestId: r.requestId, code: wrong }), { ok: false, status: 409, error: 'code-mismatch' });
  assert.equal(p.pending().length, 1, 'still pending after a wrong code');
  const ok = p.approve({ requestId: r.requestId, code: ` ${r.code} ` });
  assert.equal(ok.ok, true);
});

test('full flow: request -> pending -> approve -> token exactly once -> works -> revoke', (t) => {
  const { p, clients, events, log } = setup();
  t.after(() => p.stop());
  const r = p.request({ name: 'Google TV salon', kind: 'android-tv', ip: '127.0.0.1' });
  assert.equal(r.ok, true);
  assert.match(r.requestId, /^[0-9a-f]{32}$/);
  assert.match(r.code, /^\d{6}$/);
  assert.equal(r.expiresInSec, 300);
  assert.deepEqual(p.status(r.requestId), { ok: true, body: { state: 'pending' } });
  const pend = p.pending();
  assert.equal(pend.length, 1);
  assert.deepEqual(
    { name: pend[0].name, kind: pend[0].kind, ip: pend[0].ip, code: pend[0].code },
    { name: 'Google TV salon', kind: 'android-tv', ip: '127.0.0.1', code: r.code },
  );
  assert.equal(events[0][0], 'request');
  assert.equal(events[0][1].code, r.code);

  const a = p.approve({ code: r.code });
  assert.equal(a.ok, true);
  assert.match(a.clientId, /^android-tv-[0-9a-f]{4}$/);
  assert.deepEqual(a.scopes, ['view', 'control']);
  assert.ok(!('token' in a), 'the approver never sees the token');
  assert.equal(p.pending().length, 0);

  const s1 = p.status(r.requestId);
  assert.equal(s1.body.state, 'approved');
  assert.equal(s1.body.clientId, a.clientId);
  assert.match(s1.body.token, /^[A-Za-z0-9_-]{32}$/);
  assert.deepEqual(p.status(r.requestId), { ok: false, status: 404, error: 'not-found' }, 'exactly once');
  const c = clients.authenticate(s1.body.token);
  assert.equal(c.id, a.clientId);
  assert.deepEqual([...c.scopes], ['view', 'control']);
  assert.deepEqual(events.map((e) => [e[0], e[1].state]), [
    ['request', 'pending'],
    ['update', 'approved'],
  ]);
  clients.revoke(a.clientId);
  assert.equal(clients.authenticate(s1.body.token), null);

  const text = log.lines.join('\n');
  assert.ok(!text.includes(r.requestId), 'the requestId (bearer of the token) is never logged');
  assert.ok(!text.includes(s1.body.token), 'the token is never logged');
  assert.ok(text.includes(r.code), 'the code is logged (needed for `cli pair approve <code>`)');
});

test('approve by requestId with custom scopes; reject; errors', (t) => {
  const { p, clients } = setup({ ipIntervalMs: 0 });
  t.after(() => p.stop());
  const r1 = p.request({ name: 'Tablet', kind: 'web', ip: 'a' });
  const r2 = p.request({ name: 'Automat', kind: 'automation', ip: 'b' });
  assert.notEqual(r1.code, r2.code);
  assert.deepEqual(p.approve({ requestId: r1.requestId, scopes: ['bogus'] }), { ok: false, status: 400, error: 'bad-scopes' });
  assert.deepEqual(p.approve({ requestId: r1.requestId, scopes: [] }), { ok: false, status: 400, error: 'bad-scopes' });
  assert.deepEqual(p.approve({}), { ok: false, status: 400, error: 'bad-request' });
  assert.deepEqual(p.approve({ code: '000000' === r1.code || '000000' === r2.code ? '999999' : '000000' }), { ok: false, status: 404, error: 'not-found' });
  assert.deepEqual(p.approve({ requestId: 'f'.repeat(32) }), { ok: false, status: 404, error: 'not-found' });
  const a = p.approve({ requestId: r1.requestId, scopes: ['ring', 'view'] });
  assert.deepEqual(a.scopes, ['view', 'ring']);
  assert.deepEqual(p.approve({ requestId: r1.requestId }), { ok: false, status: 409, error: 'not-pending', state: 'approved' });
  assert.deepEqual(p.reject({ code: Number(r2.code) }), { ok: true }, 'a numeric code is accepted');
  assert.deepEqual(p.status(r2.requestId), { ok: true, body: { state: 'rejected' } });
  assert.deepEqual(p.status(r2.requestId), { ok: true, body: { state: 'rejected' } }, 'rejected stays queryable');
  assert.deepEqual(p.reject({ requestId: r2.requestId }), { ok: false, status: 409, error: 'not-pending', state: 'rejected' });
  assert.equal(clients.list().filter((c) => c.source === 'paired').length, 1);
  assert.deepEqual(p.status('not-hex'), { ok: false, status: 404, error: 'not-found' });
});

test('validation: name 1–40 characters, kind from the list', (t) => {
  const { p } = setup({ ipIntervalMs: 0 });
  t.after(() => p.stop());
  assert.deepEqual(p.request({ name: '', kind: 'web' }), { ok: false, status: 400, error: 'bad-name' });
  assert.deepEqual(p.request({ name: 'x'.repeat(41), kind: 'web' }), { ok: false, status: 400, error: 'bad-name' });
  assert.deepEqual(p.request({ kind: 'web' }), { ok: false, status: 400, error: 'bad-name' });
  assert.deepEqual(p.request({ name: 'TV', kind: 'admin' }), { ok: false, status: 400, error: 'bad-kind' });
  assert.deepEqual(p.request({ name: 'TV' }), { ok: false, status: 400, error: 'bad-kind' });
  for (const kind of ['tizen', 'android-tv', 'web', 'automation', 'other']) assert.equal(p.request({ name: 'TV', kind, ip: kind }).ok, true);
});

test('limits: 1 request per 10 s per IP, at most 5 pending; codes unique among pending', (t) => {
  const { p } = setup({ ipIntervalMs: 150 });
  t.after(() => p.stop());
  assert.equal(p.request({ name: 'A', kind: 'web', ip: '203.0.113.1' }).ok, true);
  const again = p.request({ name: 'A', kind: 'web', ip: '203.0.113.1' });
  assert.equal(again.ok, false);
  assert.equal(again.status, 429);
  assert.equal(again.error, 'too-fast');
  assert.ok(again.retryAfterMs > 0 && again.retryAfterMs <= 150);
  for (let i = 2; i <= 5; i++) assert.equal(p.request({ name: `D${i}`, kind: 'web', ip: `ip${i}` }).ok, true);
  const full = p.request({ name: 'F', kind: 'web', ip: 'ip6' });
  assert.deepEqual({ ok: full.ok, status: full.status, error: full.error }, { ok: false, status: 429, error: 'too-many-pending' });
  assert.ok(full.retryAfterMs >= 1000);
  const codes = p.pending().map((e) => e.code);
  assert.equal(new Set(codes).size, 5);
  // the default limits are the contract's
  const d = setup();
  t.after(() => d.p.stop());
  assert.deepEqual(
    { ttlMs: d.p.timing.ttlMs, ipIntervalMs: d.p.timing.ipIntervalMs, maxPending: d.p.timing.maxPending },
    { ttlMs: 300000, ipIntervalMs: 10000, maxPending: 5 },
  );
});

test('the per-IP limit expires', async (t) => {
  const { p } = setup({ ipIntervalMs: 80 });
  t.after(() => p.stop());
  assert.equal(p.request({ name: 'A', kind: 'web', ip: 'x' }).ok, true);
  assert.equal(p.request({ name: 'A', kind: 'web', ip: 'x' }).error, 'too-fast');
  await sleep(100);
  assert.equal(p.request({ name: 'A', kind: 'web', ip: 'x' }).ok, true);
});

test('expiry: pending -> expired (status, event), then forgotten; approve after expiry fails', async (t) => {
  const { p, events } = setup({ ttlMs: 120, retainMs: 150, ipIntervalMs: 0 });
  t.after(() => p.stop());
  const r = p.request({ name: 'Slow TV', kind: 'tizen', ip: 'x' });
  assert.equal(r.expiresInSec, 0);
  await sleep(170);
  assert.deepEqual(p.status(r.requestId), { ok: true, body: { state: 'expired' } });
  assert.ok(events.some((e) => e[0] === 'update' && e[1].state === 'expired' && e[1].requestId === r.requestId), 'expired event');
  assert.deepEqual(p.approve({ requestId: r.requestId }), { ok: false, status: 409, error: 'not-pending', state: 'expired' });
  assert.deepEqual(p.approve({ code: r.code }), { ok: false, status: 404, error: 'not-found' }, 'an expired code no longer matches');
  assert.equal(p.pending().length, 0, 'expired requests free their pending slot');
  await sleep(220);
  assert.deepEqual(p.status(r.requestId), { ok: false, status: 404, error: 'not-found' });
});

test('an approved token that is never fetched is dropped after the TTL (the client stays)', async (t) => {
  const { p, clients } = setup({ ttlMs: 100, ipIntervalMs: 0 });
  t.after(() => p.stop());
  const r = p.request({ name: 'TV', kind: 'tizen', ip: 'x' });
  const a = p.approve({ requestId: r.requestId });
  await sleep(150);
  assert.deepEqual(p.status(r.requestId), { ok: false, status: 404, error: 'not-found' });
  assert.ok(clients.list().some((c) => c.id === a.clientId), 'the admin can still revoke it');
});

test('stop() forgets everything', () => {
  const { p } = setup();
  const r = p.request({ name: 'TV', kind: 'tizen', ip: 'x' });
  p.stop();
  assert.deepEqual(p.status(r.requestId), { ok: false, status: 404, error: 'not-found' });
});
