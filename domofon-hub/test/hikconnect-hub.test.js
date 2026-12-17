// door.type "hikconnect" in the hub (DESIGN.md §5.7): config validation and secrets, the admin
// config API (PATCH allowlist, masked view, secret flag, server-move 422), the admin endpoints
// GET /api/admin/hikconnect and POST /api/admin/hikconnect/check over HTTP (admin vs other scopes),
// /api/state without serials or the account, the CLI command `hikconnect [--force]` and the hub
// started with startApp. The cloud is the mock in test/mocks/hikconnect.js on 127.0.0.1.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { normalizeConfig, ConfigError, registerConfigSecrets, loadConfig, configRevision, DOOR_TYPES } from '../src/config.js';
import { ConfigAdmin, checkPatch, PatchError, maskConfig, secretFlags } from '../src/core/config-admin.js';
import { createHttpServer } from '../src/http/server.js';
import { Controller } from '../src/core/controller.js';
import { ClientRegistry } from '../src/core/clients.js';
import { PairingManager } from '../src/core/pairing.js';
import { createDoor } from '../src/integrations/index.js';
import { createBus } from '../src/events.js';
import { memoryLogger, redact, silentLog } from '../src/log.js';
import { main as cliMain } from '../src/cli.js';
import { startApp } from '../src/main.js';
import { startMockHikConnect, md5 } from './mocks/hikconnect.js';
import { waitFor } from './mocks/util.js';

const T = { timeout: 30000 };
const ACC = 'anna.brama@example.com';
const PASS = 'Hub-Hc-Pass-5150';
const TOKEN = 'hc-admin-token-0123456789abcdefghijk';
const VIEW = 'hc-view-token-0123456789abcdefghijkl';
const CONTROL = 'hc-ctrl-token-0123456789abcdefghijkl';
const DEVICES = [{ deviceSerial: 'DS7788990', name: 'Furtka', deviceType: 'DS-KV0000-TEST', lockNum: '{"1":1}' }];

const dirs = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-hchub-'));
  dirs.push(d);
  return d;
}

function baseRaw(dir, door) {
  return {
    server: { token: TOKEN, port: 0, bind: '127.0.0.1', publicUrl: 'http://127.0.0.1:18097' },
    cameras: [{ id: 'furtka', url: '' }, { id: 'brama', url: '' }, { id: 'drzwi', url: '' }],
    mosaic: { hlsDir: path.join(dir, 'hls') },
    door,
    gate: { type: 'none' },
    ring: { sources: [{ type: 'webhook' }] },
    clients: [
      { id: 'viewer', kind: 'web', token: VIEW, scopes: ['view'] },
      { id: 'pilot', kind: 'automation', token: CONTROL, scopes: ['control'] },
    ],
    discovery: { mdns: false },
    host: { preventIdleSleep: false },
  };
}
const hcDoor = (hc = {}) => ({ type: 'hikconnect', hikconnect: { account: ACC, password: PASS, ...hc } });
const problemsOf = (raw) => {
  try {
    normalizeConfig(raw, { dir: '/tmp/x' });
    return [];
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return err.problems;
  }
};
function writeConfig(dir, raw) {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(raw, null, 2), { mode: 0o600 });
  return file;
}

// ------------------------------------------------------------------------------------------ config

describe('config: door.type hikconnect', () => {
  test('type and defaults: apiUrl default, lock "" (auto), account trimmed; password kept as typed', () => {
    assert.ok(DOOR_TYPES.includes('hikconnect'));
    const cfg = normalizeConfig(baseRaw('/tmp/x', hcDoor({ account: `  ${ACC} ` })), { dir: '/tmp/x' });
    assert.deepEqual(cfg.door.hikconnect, { account: ACC, password: PASS, apiUrl: 'https://api.hik-connect.com', lock: '' });
    assert.equal(cfg.door.type, 'hikconnect');
    const c2 = normalizeConfig(baseRaw('/tmp/x', hcDoor({ apiUrl: 'https://IUS.Hik-Connect.com/', lock: ' AB12/1/0 ', password: ' sp ace ' })), { dir: '/tmp/x' });
    assert.equal(c2.door.hikconnect.apiUrl, 'https://ius.hik-connect.com');
    assert.equal(c2.door.hikconnect.lock, 'AB12/1/0');
    assert.equal(c2.door.hikconnect.password, ' sp ace ');
    assert.equal(normalizeConfig(baseRaw('/tmp/x', hcDoor({ apiUrl: 'https://www.hik-connectru.com:443' })), { dir: '/tmp/x' }).door.hikconnect.apiUrl, 'https://www.hik-connectru.com');
    assert.equal(normalizeConfig(baseRaw('/tmp/x', hcDoor({ apiUrl: 'https://hc.example:8443' })), { dir: '/tmp/x' }).door.hikconnect.apiUrl, 'https://hc.example:8443');
    assert.equal(normalizeConfig(baseRaw('/tmp/x', hcDoor({ account: 600123456 })), { dir: '/tmp/x' }).door.hikconnect.account, '600123456');
  });

  test('required fields, types, apiUrl rules and the lock pattern (Polish problems without values)', () => {
    const p0 = problemsOf(baseRaw('/tmp/x', { type: 'hikconnect' }));
    assert.ok(p0.some((p) => p.startsWith('door.hikconnect.account: wymagany login')));
    assert.ok(p0.some((p) => p.startsWith('door.hikconnect.password: wymagane hasło')));
    assert.ok(problemsOf(baseRaw('/tmp/x', hcDoor({ account: '   ' }))).some((p) => p.startsWith('door.hikconnect.account: wymagany')));
    assert.ok(problemsOf(baseRaw('/tmp/x', hcDoor({ account: { x: 1 } }))).includes('door.hikconnect.account: oczekiwano tekstu'));
    assert.ok(problemsOf(baseRaw('/tmp/x', hcDoor({ account: 'a'.repeat(129) }))).some((p) => /najwyżej 128 znaków/.test(p)));
    assert.ok(problemsOf(baseRaw('/tmp/x', hcDoor({ account: 'a\u0007b' }))).some((p) => /znaki sterujące/.test(p)));
    assert.deepEqual(problemsOf(baseRaw('/tmp/x', hcDoor({ account: 'ż'.repeat(128) }))), [], '128 characters (not bytes) are fine');
    const longPw = `Pw-${'x'.repeat(130)}`;
    const pp = problemsOf(baseRaw('/tmp/x', hcDoor({ password: longPw })));
    assert.ok(pp.some((p) => p.startsWith('door.hikconnect.password: hasło może mieć najwyżej 128')));
    assert.ok(!pp.join('\n').includes(longPw), 'problems never quote the password');
    assert.ok(problemsOf(baseRaw('/tmp/x', hcDoor({ password: true }))).includes('door.hikconnect.password: oczekiwano tekstu'));
    for (const bad of ['http://api.hik-connect.com', 'https://api.hik-connect.com/v3', 'https://api.hik-connect.com?x=1', 'https://u:p@api.hik-connect.com', 'https://api.hik-connect.com:0', 'https://api.hik-connect.com:70000', 'api.hik-connect.com', 'https://', 'https://a_b.com', 42]) {
      const ps = problemsOf(baseRaw('/tmp/x', hcDoor({ apiUrl: bad })));
      assert.ok(ps.some((p) => p.startsWith('door.hikconnect.apiUrl: wymagany adres https://serwer[:port]')), String(bad));
      assert.ok(!ps.join('\n').includes('u:p@'));
    }
    for (const ok of ['', null, 'Q12345678/1/0', 'abc/999/99']) assert.deepEqual(problemsOf(baseRaw('/tmp/x', hcDoor({ lock: ok }))), [], String(ok));
    for (const bad of ['Q1', 'Q1/1', 'Q1/1000/0', 'Q1/1/100', 'Q-1/1/0', 'Q1/1/0/2']) {
      assert.ok(problemsOf(baseRaw('/tmp/x', hcDoor({ lock: bad }))).some((p) => p.startsWith('door.hikconnect.lock: oczekiwano ""')), bad);
    }
    assert.ok(problemsOf(baseRaw('/tmp/x', hcDoor({ lock: 7 }))).includes('door.hikconnect.lock: oczekiwano tekstu'));
    assert.ok(problemsOf(baseRaw('/tmp/x', { type: 'hikconnect', hikconnect: 'x' })).includes('door.hikconnect: oczekiwano obiektu'));
  });

  test('the block is optional for other door types: absent stays absent (same revision), present is checked but not required', () => {
    const raw = baseRaw('/tmp/x', { type: 'none' });
    const cfg = normalizeConfig(raw, { dir: '/tmp/x' });
    assert.equal('hikconnect' in cfg.door, false);
    assert.equal(configRevision(cfg), configRevision(normalizeConfig(baseRaw('/tmp/x', { type: 'none' }), { dir: '/tmp/x' })));
    const c2 = normalizeConfig(baseRaw('/tmp/x', { type: 'none', hikconnect: { account: ACC } }), { dir: '/tmp/x' });
    assert.deepEqual(c2.door.hikconnect, { account: ACC, password: null, apiUrl: 'https://api.hik-connect.com', lock: '' });
    assert.ok(problemsOf(baseRaw('/tmp/x', { type: 'none', hikconnect: { lock: 'nope' } })).some((p) => p.startsWith('door.hikconnect.lock')));
  });

  test('registerConfigSecrets masks the password and its MD5; publicConfig shows only the type', () => {
    const cfg = normalizeConfig(baseRaw('/tmp/x', hcDoor()), { dir: '/tmp/x' });
    registerConfigSecrets(cfg);
    assert.equal(redact(`a ${PASS} b`), 'a *** b');
    assert.equal(redact(`h=${md5(PASS)}`), 'h=***');
    assert.equal(redact(ACC), ACC, 'the account is not a secret (the admin view shows it)');
  });
});

// ------------------------------------------------------------------------------------- admin config

describe('admin config API', () => {
  test('PATCH allowlist: door.hikconnect.{account,password,apiUrl,lock} only, never the whole block', () => {
    checkPatch({ door: { type: 'hikconnect', hikconnect: { account: ACC, password: PASS, apiUrl: 'https://api.hik-connect.com', lock: '' } } });
    checkPatch({ door: { hikconnect: { password: { $keep: true }, lock: null } } });
    const fk = (patch) => {
      try {
        checkPatch(patch);
      } catch (err) {
        assert.ok(err instanceof PatchError);
        return err.body;
      }
      return null;
    };
    assert.deepEqual(fk({ door: { hikconnect: { featureCode: 'x' } } }), { error: 'forbidden-key', key: 'door.hikconnect.featureCode' });
    assert.equal(fk({ door: { hikconnect: null } }).error, 'bad-patch');
    assert.equal(fk({ door: { hikconnect: { account: { a: 1 } } } }).error, 'bad-patch');
  });

  test('masked view and secret flag; a server move needs the password again (422)', async () => {
    const dir = tmp();
    const file = writeConfig(dir, baseRaw(dir, hcDoor({ apiUrl: 'https://ius.hik-connect.com', lock: 'DS7788990/1/0' })));
    const { cfg } = loadConfig(file);
    const log = memoryLogger('debug');
    const ca = new ConfigAdmin({ file, cfg, log });
    const r = ca.read();
    assert.equal(r.status, 200);
    assert.equal(r.body.config.door.hikconnect.password, null);
    assert.equal(r.body.config.door.hikconnect.account, ACC);
    assert.equal(r.body.config.door.hikconnect.apiUrl, 'https://ius.hik-connect.com');
    assert.equal(r.body.config.door.hikconnect.lock, 'DS7788990/1/0');
    assert.equal(r.body.secrets['door.hikconnect.password'], true);
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes(PASS) && !text.includes(md5(PASS)));
    assert.equal(maskConfig(cfg).door.hikconnect.password, null);
    assert.equal(Object.hasOwn(secretFlags(normalizeConfig(baseRaw(dir, { type: 'none' }), { dir })), 'door.hikconnect.password'), false);
    {
      const moved = await ca.apply({ patch: { door: { hikconnect: { apiUrl: 'https://evil.example' } } } });
      assert.equal(moved.status, 422);
      assert.deepEqual(moved.body.problems, ['door.hikconnect.apiUrl: zmiana serwera Hik-Connect wymaga ponownego podania hasła (door.hikconnect.password)']);
      const back = await ca.apply({ patch: { door: { hikconnect: { apiUrl: null } } } });
      assert.equal(back.status, 422, 'back to the default server is a move too');
      const port = await ca.apply({ patch: { door: { hikconnect: { apiUrl: 'https://ius.hik-connect.com:8443' } } }, dryRun: true });
      assert.equal(port.status, 422, 'another port is a move');
      const kept = await ca.apply({ patch: { door: { hikconnect: { apiUrl: 'https://IUS.hik-connect.com/', password: { $keep: true } } } }, dryRun: true });
      assert.equal(kept.status, 200, 'the same server (other spelling) is no move');
      const ok = await ca.apply({ patch: { door: { hikconnect: { apiUrl: 'https://www.hik-connectru.com', password: 'New-Hc-Pass-1' } } } });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.restart, true);
      const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(disk.door.hikconnect.apiUrl, 'https://www.hik-connectru.com');
      assert.equal(disk.door.hikconnect.password, 'New-Hc-Pass-1');
      const acct = await ca.apply({ patch: { door: { hikconnect: { account: 'other@example.com', lock: '' } } } });
      assert.equal(acct.status, 200, 'account and lock need no password');
      const off = await ca.apply({ patch: { door: { type: 'none' } } });
      assert.equal(off.status, 200);
      const noPw = await ca.apply({ patch: { door: { type: 'hikconnect', hikconnect: { password: null } } } });
      assert.equal(noPw.status, 422);
      assert.ok(noPw.body.problems.some((p) => p.startsWith('door.hikconnect.password: wymagane hasło')));
      for (const line of log.lines) assert.ok(!line.includes('New-Hc-Pass-1') && !line.includes(PASS));
    }
  });

  test('turning Hik-Connect on over the API (the Portal flow): type + account + password + lock', async () => {
    const dir = tmp();
    const file = writeConfig(dir, baseRaw(dir, { type: 'none' }));
    const { cfg } = loadConfig(file);
    const ca = new ConfigAdmin({ file, cfg });
    const r = await ca.apply({ patch: { door: { type: 'hikconnect', hikconnect: { account: ACC, password: PASS, apiUrl: 'https://api.hik-connect.com', lock: '' } } }, source: 'portal' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.sections, ['door']);
    const g = ca.read().body;
    assert.equal(g.secrets['door.hikconnect.password'], true);
    assert.equal(g.config.door.type, 'hikconnect');
  });
});

// ------------------------------------------------------------------------------------- HTTP server

class FakePipeline extends EventEmitter {
  constructor() {
    super();
    this.hlsDir = os.tmpdir();
  }
  async start() {}
  async stop() {}
  touch() {}
  isRunning() {
    return false;
  }
  state() {
    return { running: false, cameras: [] };
  }
}

function request(port, method, p, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: p, agent: false, headers: { ...(token ? { 'X-Domofon-Token': token } : {}), 'Content-Type': 'application/json', ...headers } },
      (res) => {
        let t = '';
        res.on('data', (c) => (t += c));
        res.on('end', () => {
          let json;
          try {
            json = JSON.parse(t);
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode, text: t, json });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

describe('HTTP: /api/admin/hikconnect, /api/state, /api/door/open', () => {
  let S;
  before(async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
    const dir = tmp();
    const file = writeConfig(dir, baseRaw(dir, hcDoor({ apiUrl: mock.httpsUrl })));
    const { cfg } = loadConfig(file);
    const log = memoryLogger('debug');
    const bus = createBus();
    const door = createDoor(cfg, { log: log.child('integracje'), configDir: dir, hikconnect: { insecureLoopback: true } });
    const pipeline = new FakePipeline();
    const controller = new Controller({ cfg, log: log.child('sterownik'), bus, pipeline, door, displays: [], ringSources: [], timing: { minIntervalMs: 0 } });
    const clients = new ClientRegistry({ cfg, log });
    const pairing = new PairingManager({ clients, bus, log });
    const server = createHttpServer({ cfg, controller, pipeline, log: log.child('http'), bus, clients, pairing, admin: { hikconnect: door } });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    S = { mock, dir, cfg, log, door, controller, clients, pairing, server, port: server.address().port };
  });
  after(async () => {
    S.server.closeAllConnections();
    await new Promise((r) => S.server.close(r));
    S.pairing.stop();
    S.clients.close();
    await S.controller.stop();
    await S.mock.close();
  });

  test('scopes: 401 without a token, 403 for view/control (also for the check), nothing sent to the cloud', async () => {
    for (const [m, p] of [['GET', '/api/admin/hikconnect'], ['POST', '/api/admin/hikconnect/check']]) {
      const body = m === 'POST' ? { force: true } : undefined;
      assert.equal((await request(S.port, m, p, { body })).status, 401);
      for (const tok of [VIEW, CONTROL]) {
        const r = await request(S.port, m, p, { token: tok, body });
        assert.equal(r.status, 403);
        assert.deepEqual(r.json, { error: 'forbidden', need: 'admin' });
      }
    }
    const q = await request(S.port, 'POST', `/api/admin/hikconnect/check?token=${TOKEN}`, { body: {} });
    assert.equal(q.status, 401, 'a POST needs the header token');
    assert.equal(S.mock.requests.length, 0);
  });

  test('GET before any contact, then POST check (with the actor in the log), then GET again: masked, no secrets', async () => {
    const g0 = await request(S.port, 'GET', '/api/admin/hikconnect', { token: TOKEN });
    assert.equal(g0.status, 200);
    assert.equal(g0.json.status, 'unknown');
    assert.equal(g0.json.account, 'a***@example.com');
    assert.deepEqual(g0.json.session, { valid: false, expiresAt: null });
    const bad = await request(S.port, 'POST', '/api/admin/hikconnect/check', { token: TOKEN, body: { force: 'yes' } });
    assert.deepEqual([bad.status, bad.json], [400, { error: 'bad-request', field: 'force' }]);
    const badJson = await request(S.port, 'POST', '/api/admin/hikconnect/check', { token: TOKEN, body: '{nope' });
    assert.deepEqual([badJson.status, badJson.json], [400, { error: 'bad-json' }]);
    assert.equal(S.mock.requests.length, 0);
    const c = await request(S.port, 'POST', '/api/admin/hikconnect/check', { token: TOKEN, body: { force: false }, headers: { 'X-Domofon-Actor': 'portal:anna' } });
    assert.equal(c.status, 200);
    assert.equal(c.json.status, 'ok', c.json.error);
    assert.deepEqual(Object.keys(c.json).sort(), ['account', 'backoffUntil', 'baseUrl', 'error', 'latch', 'lastCheckAt', 'lastLoginAt', 'lock', 'locks', 'session', 'status', 'type'].sort());
    assert.deepEqual(c.json.lock, { id: 'DS7788990/1/0', deviceName: 'Furtka', deviceSerial: 'DS7788990', channel: 1, lockIndex: 0 });
    assert.deepEqual(c.json.locks, [{ id: 'DS7788990/1/0', deviceName: 'Furtka', deviceSerial: 'DS7788990', deviceType: 'DS-KV0000-TEST', channel: 1, lockIndex: 0 }]);
    assert.equal(c.json.session.valid, true);
    assert.equal(S.mock.byKind('login').length, 1);
    assert.match(S.log.lines.join('\n'), /Hik-Connect: sprawdzenie połączenia na żądanie api:admin\(portal:anna\)@127\.0\.0\.1/);
    const empty = await request(S.port, 'POST', '/api/admin/hikconnect/check', { token: TOKEN });
    assert.equal(empty.status, 200, 'an empty body is {force:false}');
    assert.equal(S.mock.byKind('login').length, 1, 'the session is reused');
    const g = await request(S.port, 'GET', '/api/admin/hikconnect', { token: TOKEN });
    const secrets = [PASS, md5(PASS), ACC, ...S.mock.issued];
    for (const r of [c, empty, g]) for (const s of secrets) assert.ok(!r.text.includes(s), `secret in the admin answer (${s.slice(0, 5)}…)`);
  });

  test('/api/state (view): door.hikconnect {status, lockName}, no serial and no account; door/open works for control', async () => {
    const s = await request(S.port, 'GET', '/api/state', { token: VIEW });
    assert.equal(s.status, 200);
    assert.equal(s.json.door.type, 'hikconnect');
    assert.deepEqual(s.json.door.hikconnect, { status: 'ok', lockName: 'Furtka' });
    assert.equal(s.json.door.error, null);
    const o = await request(S.port, 'POST', '/api/door/open', { token: CONTROL });
    assert.equal(o.status, 200, o.text);
    assert.equal(o.json.ok, true);
    assert.equal(S.mock.byKind('unlock').length, 1);
    assert.equal(S.mock.byKind('unlock')[0].path, '/v3/devconfig/v1/call/DS7788990/1/remote/unlock');
    // several locks: the open error and the state stay without serials, the admin view lists them
    S.mock.setDevices([]);
    const ch = await request(S.port, 'POST', '/api/admin/hikconnect/check', { token: TOKEN, body: {} });
    assert.equal(ch.json.error, 'Na koncie Hik-Connect nie ma zamków');
    const o2 = await request(S.port, 'POST', '/api/door/open', { token: CONTROL });
    assert.deepEqual([o2.status, o2.json.code, o2.json.error], [502, 'NO_LOCK', 'Na koncie Hik-Connect nie ma zamków']);
    S.mock.setDevices([...DEVICES, { deviceSerial: 'DS1122334', name: 'Brama boczna', lockNum: '{"1":1}' }]);
    const o3 = await request(S.port, 'POST', '/api/door/open', { token: CONTROL });
    assert.equal(o3.status, 502);
    assert.equal(o3.json.code, 'MANY_LOCKS');
    const s2 = await request(S.port, 'GET', '/api/state', { token: VIEW });
    for (const r of [o3, s2]) {
      for (const x of ['DS7788990', 'DS1122334', ACC, PASS]) assert.ok(!r.text.includes(x), `${x} in a view/control answer`);
    }
    assert.equal(s2.json.door.hikconnect.status, 'error');
    const g = await request(S.port, 'GET', '/api/admin/hikconnect', { token: TOKEN });
    assert.match(g.json.error, /DS7788990\/1\/0 \(Furtka\), DS1122334\/1\/0 \(Brama boczna\)/);
  });

  test('without a Hik-Connect door: 404 not-configured', async (t) => {
    const raw = baseRaw('/tmp/x', { type: 'none' });
    const cfg = normalizeConfig(raw, { dir: '/tmp/x' });
    const controller = new Controller({ cfg, bus: createBus(), displays: [] });
    const server = createHttpServer({ cfg, controller, pipeline: new FakePipeline() });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await controller.stop();
    });
    const port = server.address().port;
    const g = await request(port, 'GET', '/api/admin/hikconnect', { token: TOKEN });
    assert.deepEqual([g.status, g.json], [404, { error: 'not-configured' }]);
    const p = await request(port, 'POST', '/api/admin/hikconnect/check', { token: TOKEN, body: { force: true } });
    assert.deepEqual([p.status, p.json], [404, { error: 'not-configured' }]);
  });
});

// ------------------------------------------------------------------------------------------- CLI

function capture() {
  let text = '';
  const w = new Writable({
    write(chunk, enc, cb) {
      text += chunk;
      cb();
    },
  });
  return { w, get text() {
    return text;
  } };
}

async function runCli(args, extraIo = {}) {
  const out = capture();
  const err = capture();
  const code = await cliMain(args, { stdout: out.w, stderr: err.w, env: { ...process.env, DOMOFON_CONFIG: '' }, ...extraIo });
  return { code, out: out.text, err: err.text, all: out.text + err.text };
}

describe('CLI: node src/cli.js hikconnect [--force]', () => {
  test('lists the account (masked), server, session and locks; a latch shows the code and what to do; --force tries once', T, async () => {
    const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: [...DEVICES, { deviceSerial: 'DS1122334', name: 'Brama boczna', lockNum: '{"1":1}' }] });
    try {
      const dir = tmp();
      const file = writeConfig(dir, baseRaw(dir, hcDoor({ apiUrl: mock.httpsUrl })));
      const io = { hikconnect: { insecureLoopback: true } };
      const r = await runCli(['hikconnect', '--config', file], io);
      assert.equal(r.code, 1, 'two locks and none chosen: exit 1');
      assert.match(r.out, /Konto: +a\*\*\*@example\.com/);
      assert.match(r.out, /Sesja: +ważna do \d{4}-\d\d-\d\d \d\d:\d\d/);
      assert.match(r.out, /Zamki na koncie \(2\):/);
      assert.match(r.out, /DS7788990\/1\/0 +Furtka/);
      assert.match(r.out, /DS1122334\/1\/0 +Brama boczna/);
      assert.match(r.out, /Wpisz ID wybranego zamka w door\.hikconnect\.lock/);
      assert.ok(fs.existsSync(path.join(dir, 'state', 'hikconnect.json')), 'the hub state file next to the config');
      assert.equal((fs.statSync(path.join(dir, 'state', 'hikconnect.json')).mode & 0o777), 0o600);
      // choose the lock: ok, exit 0, session reused (no second login)
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.door.hikconnect.lock = 'DS7788990/1/0';
      fs.writeFileSync(file, JSON.stringify(raw));
      const ok = await runCli(['hikconnect', '--config', file], io);
      assert.equal(ok.code, 0, ok.all);
      assert.match(ok.out, /Stan: +połączono/);
      assert.match(ok.out, /Zamek: +DS7788990\/1\/0 \(Furtka\)/);
      assert.equal(mock.byKind('login').length, 1);
      assert.equal(mock.byKind('unlock').length, 0, 'the CLI never opens the wicket');
      // wrong password: latched with the advice; without --force nothing is sent the next time
      raw.door.hikconnect.password = 'Wrong-Pass-1';
      fs.writeFileSync(file, JSON.stringify(raw));
      const bad = await runCli(['hikconnect', '--config', file], io);
      assert.equal(bad.code, 1);
      assert.match(bad.out, /Stan: +logowanie wstrzymane/);
      assert.match(bad.out, /Blokada logowania: +kod 1014/);
      assert.match(bad.out, /Co zrobić: +popraw hasło/);
      assert.match(bad.out, /node src\/cli\.js hikconnect --force/);
      const n = mock.requests.length;
      const again = await runCli(['hikconnect', '--config', file], io);
      assert.equal(again.code, 1);
      assert.equal(mock.requests.length, n, 'latched: no request');
      const forced = await runCli(['hikconnect', '--force', '--config', file], io);
      assert.equal(forced.code, 1);
      assert.match(forced.out, /wymuszona próba logowania/);
      assert.equal(mock.byKind('login').length, 3, 'exactly one more login');
      for (const x of [bad, again, forced, ok, r]) {
        for (const s of [PASS, 'Wrong-Pass-1', md5(PASS), md5('Wrong-Pass-1'), ACC, ...mock.issued]) assert.ok(!x.all.includes(s), `secret in CLI output (${s.slice(0, 5)}…)`);
      }
    } finally {
      await mock.close();
    }
  });

  test('another door type -> exit 2 with a hint; help lists the command', T, async () => {
    const dir = tmp();
    const file = writeConfig(dir, baseRaw(dir, { type: 'none' }));
    const r = await runCli(['hikconnect', '--config', file]);
    assert.equal(r.code, 2);
    assert.match(r.err, /Furtka nie korzysta z Hik-Connect \(door\.type = none\)/);
    const h = await runCli(['help']);
    assert.match(h.out, /hikconnect \[--force\]/);
    const v = await runCli(['validate', '--config', writeConfig(tmp(), baseRaw(dir, hcDoor({ lock: 'DS7788990/1/0' })))]);
    assert.equal(v.code, 0, v.all);
    assert.match(v.out, /Furtka: +hikconnect \(konto a\*\*\*@example\.com, serwer https:\/\/api\.hik-connect\.com, zamek DS7788990\/1\/0\)/);
    assert.ok(!v.all.includes(PASS));
  });
});

// ------------------------------------------------------------------------------------- startApp

test('startApp: startup check (login + list), a restart only lists (persisted session); admin route and door wired', T, async () => {
  const mock = await startMockHikConnect({ account: ACC, password: PASS, devices: DEVICES });
  const dir = tmp();
  const file = writeConfig(dir, baseRaw(dir, hcDoor({ apiUrl: mock.httpsUrl })));
  const integrationDeps = { hikconnect: { insecureLoopback: true, startDelayMs: 20 } };
  let app = await startApp({ configPath: file, log: silentLog, integrationDeps });
  try {
    await waitFor(() => mock.byKind('list').length === 1, { message: 'startup check' });
    assert.equal(mock.byKind('login').length, 1);
    const g = await request(app.port, 'GET', '/api/admin/hikconnect', { token: TOKEN });
    assert.equal(g.status, 200);
    await waitFor(async () => (await request(app.port, 'GET', '/api/admin/hikconnect', { token: TOKEN })).json.status === 'ok');
    const s = await request(app.port, 'GET', '/api/state', { token: VIEW });
    assert.deepEqual(s.json.door.hikconnect, { status: 'ok', lockName: 'Furtka' });
    assert.ok(!s.text.includes('DS7788990') && !s.text.includes(ACC));
    const st = await runCli(['status', '--config', file, '--hub', `http://127.0.0.1:${app.port}`]);
    assert.equal(st.code, 0, st.all);
    assert.match(st.out, /Furtka: hikconnect \(Hik-Connect: połączono, zamek „Furtka”\), ostatnio: brak/);
    await app.stop();
    app = await startApp({ configPath: file, log: silentLog, integrationDeps });
    await waitFor(() => mock.byKind('list').length === 2, { message: 'second startup check' });
    assert.equal(mock.byKind('login').length, 1, 'the restart reuses the persisted session');
    const o = await request(app.port, 'POST', '/api/door/open', { token: TOKEN });
    assert.equal(o.status, 200, o.text);
    assert.equal(mock.byKind('unlock').length, 1);
  } finally {
    await app.stop();
    await mock.close();
  }
});
