// ClientRegistry (DESIGN.md §12.1): tokens, scopes, config vs paired clients, clients.json.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClientRegistry, hasScope, hashToken, CLIENTS_FILE } from '../src/core/clients.js';
import { normalizeConfig, generateToken } from '../src/config.js';
import { memoryLogger, redact } from '../src/log.js';

const ADMIN = 'clients-test-admin-token-0123456789';
const VIEW = 'clients-test-view-token-abcdefghijk';
const TVT = 'clients-test-tv-token-ABCDEFGHIJKLM';

function cfg(extra = {}) {
  return normalizeConfig({
    server: { token: ADMIN },
    cameras: [{ url: '' }, { url: '' }, { url: '' }],
    door: { type: 'none' },
    gate: { type: 'none' },
    ring: { sources: [{ type: 'webhook' }] },
    clients: [
      { id: 'viewer', name: 'Telefon', kind: 'web', token: VIEW, scopes: ['view'] },
      { id: 'samsung-tv', name: 'Samsung TV', kind: 'tizen', token: TVT, scopes: ['view', 'control'] },
    ],
    ...extra,
  });
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-clients-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('hasScope: admin implies every scope; null scope is public', () => {
  assert.equal(hasScope({ scopes: ['admin'] }, 'control'), true);
  assert.equal(hasScope({ scopes: ['admin'] }, 'ring'), true);
  assert.equal(hasScope({ scopes: ['view'] }, 'view'), true);
  assert.equal(hasScope({ scopes: ['view'] }, 'control'), false);
  assert.equal(hasScope({ scopes: ['view', 'control'] }, 'admin'), false);
  assert.equal(hasScope(null, 'view'), false);
  assert.equal(hasScope(null, null), true);
});

test('authenticate: server.token is the built-in admin, config clients have their scopes', () => {
  const reg = new ClientRegistry({ cfg: cfg() });
  const a = reg.authenticate(ADMIN);
  assert.equal(a.id, 'admin');
  assert.deepEqual([...a.scopes], ['admin']);
  assert.equal(a.builtin, true);
  assert.equal(reg.authenticate(VIEW).id, 'viewer');
  assert.equal(reg.authenticate(TVT).id, 'samsung-tv');
  assert.deepEqual(reg.me(reg.authenticate(TVT)), { id: 'samsung-tv', name: 'Samsung TV', kind: 'tizen', scopes: ['view', 'control'] });
  for (const bad of ['', null, undefined, 42, `${ADMIN}x`, ADMIN.slice(0, -1), 'x'.repeat(ADMIN.length), 'y'.repeat(5000)]) {
    assert.equal(reg.authenticate(bad), null, String(bad).slice(0, 20));
  }
});

test('authenticate compares against every token (no early return) with timingSafeEqual', async (t) => {
  const crypto = await import('node:crypto');
  const reg = new ClientRegistry({ cfg: cfg() });
  const orig = crypto.default.timingSafeEqual;
  let calls = 0;
  t.mock.method(crypto.default, 'timingSafeEqual', (a, b) => {
    calls++;
    return orig(a, b);
  });
  reg.authenticate(ADMIN); // matches the FIRST record
  assert.equal(calls, 3, 'all three tokens compared although the first matched');
  calls = 0;
  reg.authenticate('nope-nope-nope-nope-nope-nope');
  assert.equal(calls, 3);
  calls = 0;
  reg.authenticate('');
  assert.equal(calls, 3, 'rejected shapes do the same work');
});

test('a token that authenticated is registered for log redaction', () => {
  const reg = new ClientRegistry({ cfg: cfg() });
  const { token } = reg.addPaired({ name: 'TV', kind: 'android-tv', scopes: ['view'] });
  assert.ok(!redact(`x ${token} y`).includes(token), 'issued tokens are masked');
  assert.ok(!redact(`a ${VIEW} b`).includes(VIEW), 'config client tokens are masked');
});

test('list() never contains tokens or hashes; sse counts', () => {
  const reg = new ClientRegistry({ cfg: cfg() });
  const { token } = reg.addPaired({ name: 'Salon', kind: 'android-tv', scopes: ['view', 'control'] });
  reg.sseOpened('viewer');
  reg.sseOpened('viewer');
  reg.sseClosed('viewer');
  const list = reg.list();
  assert.deepEqual(
    list.map((c) => [c.id.replace(/-[0-9a-f]{4}$/, '-XXXX'), c.source, c.sse]),
    [
      ['admin', 'config', 0],
      ['viewer', 'config', 1],
      ['samsung-tv', 'config', 0],
      ['android-tv-XXXX', 'paired', 0],
    ],
  );
  const text = JSON.stringify(list);
  for (const s of [ADMIN, VIEW, TVT, token, hashToken(token).toString('hex'), hashToken(VIEW).toString('hex')]) {
    assert.ok(!text.includes(s));
  }
  for (const c of list) assert.deepEqual(Object.keys(c).sort(), ['createdAt', 'id', 'kind', 'lastSeenAt', 'name', 'scopes', 'source', 'sse']);
});

test('addPaired: id <kind>-<4 hex>, fresh 32-char token, default scopes view+control, name sanitised', () => {
  const reg = new ClientRegistry({ cfg: cfg() });
  const a = reg.addPaired({ name: '  Salon\u0007 TV\n ', kind: 'android-tv' });
  assert.match(a.client.id, /^android-tv-[0-9a-f]{4}$/);
  assert.match(a.token, /^[A-Za-z0-9_-]{32}$/);
  assert.deepEqual(a.client.scopes, ['view', 'control']);
  assert.equal(a.client.name, 'Salon TV');
  assert.equal(a.client.source, 'paired');
  assert.equal(reg.authenticate(a.token).id, a.client.id);
  const b = reg.addPaired({ name: 'x', kind: 'web', scopes: ['ring', 'view'] });
  assert.deepEqual(b.client.scopes, ['view', 'ring'], 'scopes in canonical order');
  assert.notEqual(a.token, b.token);
});

test('revoke: paired ok, config/admin 409-style CONFIG, unknown NOT_FOUND; events', () => {
  const reg = new ClientRegistry({ cfg: cfg() });
  const seen = [];
  reg.on('revoked', (id) => seen.push(['revoked', id]));
  reg.on('change', () => seen.push(['change']));
  const { client, token } = reg.addPaired({ name: 'TV', kind: 'tizen' });
  assert.deepEqual(reg.revoke('viewer'), { ok: false, code: 'CONFIG' });
  assert.deepEqual(reg.revoke('admin'), { ok: false, code: 'CONFIG' });
  assert.deepEqual(reg.revoke('nope'), { ok: false, code: 'NOT_FOUND' });
  assert.deepEqual(reg.revoke(client.id), { ok: true });
  assert.equal(reg.authenticate(token), null);
  assert.deepEqual(seen, [['change'], ['revoked', client.id], ['change']]);
});

test('clients.json: mode 0600, atomic write, only token hashes, survives a restart', (t) => {
  const dir = tmpDir(t);
  const stateDir = path.join(dir, 'state');
  const log = memoryLogger('debug');
  const reg = new ClientRegistry({ cfg: cfg(), stateDir, log });
  assert.deepEqual(reg.load(), { loaded: 0, skipped: 0 }, 'a missing file is fine');
  const a = reg.addPaired({ name: 'Google TV salon', kind: 'android-tv', scopes: ['view', 'control'] });
  const b = reg.addPaired({ name: 'Tablet', kind: 'web', scopes: ['view'] });
  const file = path.join(stateDir, CLIENTS_FILE);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(stateDir), [CLIENTS_FILE], 'no temp file left behind');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes(a.token) && !text.includes(b.token), 'tokens are never written');
  assert.ok(!text.includes(ADMIN) && !text.includes(VIEW), 'config tokens are not written either');
  const data = JSON.parse(text);
  assert.equal(data.version, 1);
  assert.deepEqual(
    data.clients.map((c) => [c.id, c.tokenSha256]),
    [
      [a.client.id, hashToken(a.token).toString('hex')],
      [b.client.id, hashToken(b.token).toString('hex')],
    ],
  );
  const logText = log.lines.join('\n');
  assert.ok(!logText.includes(a.token) && !logText.includes(b.token), 'tokens never logged');

  // restart: a new registry on the same state dir knows both paired clients
  const reg2 = new ClientRegistry({ cfg: cfg(), stateDir });
  assert.deepEqual(reg2.load(), { loaded: 2, skipped: 0 });
  assert.equal(reg2.authenticate(a.token).id, a.client.id);
  assert.equal(reg2.authenticate(b.token).source, 'paired');
  assert.deepEqual([...reg2.authenticate(b.token).scopes], ['view']);
  reg2.revoke(a.client.id);
  const reg3 = new ClientRegistry({ cfg: cfg(), stateDir });
  reg3.load();
  assert.equal(reg3.authenticate(a.token), null, 'revocation is persisted');
  assert.equal(reg3.authenticate(b.token).id, b.client.id);
});

test('clients.json: invalid entries and id clashes with config are skipped; a corrupt file is set aside', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, CLIENTS_FILE);
  const good = generateToken();
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      clients: [
        { id: 'viewer', name: 'clash', kind: 'web', scopes: ['admin'], tokenSha256: hashToken('a'.repeat(32)).toString('hex') },
        { id: 'BAD ID', kind: 'web', scopes: ['view'], tokenSha256: hashToken('b'.repeat(32)).toString('hex') },
        { id: 'web-0001', kind: 'web', scopes: ['root'], tokenSha256: hashToken('c'.repeat(32)).toString('hex') },
        { id: 'web-0002', kind: 'web', scopes: ['view'], tokenSha256: 'zz' },
        { id: 'web-0003', kind: 'strange', name: 'ok', scopes: ['view'], tokenSha256: hashToken(good).toString('hex') },
      ],
    }),
    { mode: 0o644 },
  );
  const log = memoryLogger('debug');
  const reg = new ClientRegistry({ cfg: cfg(), stateDir: dir, log });
  assert.deepEqual(reg.load(), { loaded: 1, skipped: 4 });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'a too broad mode is tightened');
  assert.equal(reg.authenticate('a'.repeat(32)), null, 'a paired entry can never take over a config id');
  const c = reg.authenticate(good);
  assert.equal(c.id, 'web-0003');
  assert.equal(c.kind, 'other', 'unknown kind -> other');

  fs.writeFileSync(file, '{ not json', { mode: 0o600 });
  const reg2 = new ClientRegistry({ cfg: cfg(), stateDir: dir, log });
  assert.deepEqual(reg2.load(), { loaded: 0, skipped: 0 });
  assert.ok(fs.readdirSync(dir).some((f) => f.startsWith(`${CLIENTS_FILE}.uszkodzony-`)), 'the corrupt file is kept aside');
  assert.ok(!fs.existsSync(file));
});

test('lastSeenAt: updated in memory on every touch, persisted at most once per period', async (t) => {
  const dir = tmpDir(t);
  const reg = new ClientRegistry({ cfg: cfg(), stateDir: dir, timing: { seenPersistMs: 150 } });
  const { client, token } = reg.addPaired({ name: 'TV', kind: 'tizen' });
  const file = path.join(dir, CLIENTS_FILE);
  const writes = () => fs.statSync(file).mtimeMs;
  const rec = reg.authenticate(token);
  const viewer = reg.authenticate(VIEW);
  reg.touch(viewer);
  assert.ok(viewer.lastSeenAt > 0, 'config clients: memory only');
  const m0 = writes();
  const t0 = Date.now();
  reg.touch(rec);
  reg.touch(rec);
  reg.touch(rec);
  assert.ok(reg.list().find((c) => c.id === client.id).lastSeenAt >= t0);
  await new Promise((r) => setTimeout(r, 40));
  const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8')).clients[0].lastSeenAt;
  assert.equal(onDisk(), null, 'not yet written (the add just persisted)');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(onDisk() >= t0, 'written once the period passed');
  assert.ok(writes() >= m0);
  reg.touch(rec);
  const last = rec.lastSeenAt;
  reg.close(); // flushes
  assert.equal(onDisk(), last);
});

test('in-memory registry (no stateDir) works without a file', () => {
  const reg = new ClientRegistry({ cfg: cfg() });
  assert.deepEqual(reg.load(), { loaded: 0, skipped: 0 });
  const { token } = reg.addPaired({ name: 'x', kind: 'other' });
  assert.ok(reg.authenticate(token));
  reg.close();
});
