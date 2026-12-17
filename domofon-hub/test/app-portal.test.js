// The hub with the §13.2 additions wired in (main.js): state().process and state().host.portalAttach
// for admins only, GET /api/admin/logs fed by the root logger tree, the graceful self-restart after
// POST /api/admin/restart and after an applied PUT /api/admin/config (in process with an injected
// exit function, and as a spawned main.js that really exits with code 0), and the CLI `status`
// and `pair approve <code> --scopes admin` against a running hub. The fake docker
// (test/mocks/fake-docker.js) stands in for Docker; nothing leaves 127.0.0.1.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startApp } from '../src/main.js';
import { memoryLogger } from '../src/log.js';
import { createBus } from '../src/events.js';
import { makeFakeDocker } from './mocks/fake-docker.js';
import { waitFor } from './mocks/util.js';

const SERVER = fileURLToPath(new URL('..', import.meta.url));
const MAIN = path.join(SERVER, 'src', 'main.js');
const CLI = path.join(SERVER, 'src', 'cli.js');
const ADMIN = 'app-portal-admin-token-0123456789ab';
const VIEW = 'app-portal-view-token-0123456789abc';
const HIK_PW = 'App-Portal-Hik-Pass-77';
const PROJECT = 'portal-service-domofon';
const CID = 'feedface0123456789abcdef01234567';

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeHubConfig(dir, { docker, portal = true } = {}) {
  const file = path.join(dir, 'config.json');
  const raw = {
    server: { token: ADMIN, port: 0, bind: '127.0.0.1', publicUrl: 'http://127.0.0.1:1' },
    cameras: [{ url: '' }, { url: '' }, { url: '' }],
    mosaic: { hlsDir: path.join(dir, 'hls') },
    hikvision: { host: '127.0.0.1', port: 1, username: 'admin', password: HIK_PW },
    door: { type: 'none' },
    gate: { type: 'none' },
    ring: { sources: [{ type: 'webhook' }] },
    tv: { host: null, launchOnRing: false },
    clients: [{ id: 'viewer', kind: 'web', token: VIEW, scopes: ['view'] }],
    discovery: { mdns: false },
    host: { preventIdleSleep: false },
    portal: { enabled: portal, attach: { docker, project: PROJECT, service: 'web', intervalSec: 2 } },
  };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2), { mode: 0o600 });
  return file;
}

function fakeDocker(t) {
  const fd = makeFakeDocker({
    initial: { containers: [{ id: CID, labels: { 'com.docker.compose.project': PROJECT, 'com.docker.compose.service': 'web' }, networks: [`${PROJECT}_service_internal`] }] },
  });
  t.after(() => fd.cleanup());
  return fd;
}

function request(port, method, p, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const h = { ...headers, ...(token ? { 'X-Domofon-Token': token } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) };
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: h, agent: false }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => {
        let json;
        try {
          json = JSON.parse(t);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, json, text: t });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function childEnv(extra = {}) {
  const env = { ...process.env, DOMOFON_LOG_LEVEL: 'info', ...extra };
  delete env.DOMOFON_CONFIG;
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: SERVER, env: childEnv({ DOMOFON_LOG_LEVEL: 'silent' }), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (c) => (out += c));
    p.stderr.on('data', (c) => (err += c));
    const timer = setTimeout(() => {
      p.kill('SIGKILL');
      reject(new Error(`cli ${args.join(' ')} timed out`));
    }, 30000);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err, all: out + err });
    });
  });
}

/** Spawns `node src/main.js --config <file>`; resolves once it listens. */
async function spawnHub(t, file) {
  const child = spawn(process.execPath, [MAIN, '--config', file], { cwd: SERVER, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const m = await waitFor(() => /Nasłuchuję na http:\/\/127\.0\.0\.1:(\d+)/.exec(out), { timeoutMs: 15000, message: `hub listening\n${out}` });
  return { child, port: Number(m[1]), output: () => out, exited };
}

const noSecret = (text, what) => {
  for (const s of [ADMIN, VIEW, HIK_PW]) assert.ok(!String(text).includes(s), `${what} leaks a secret`);
};

test('in process: process + portalAttach state for admins only, logs from the root tree, restart via the injected exit', async (t) => {
  const dir = tmpDir(t, 'domofon-app-portal-');
  const fd = fakeDocker(t);
  const file = writeHubConfig(dir, { docker: fd.bin });
  const log = memoryLogger('info');
  const exits = [];
  const app = await startApp({ configPath: file, log, bus: createBus(), exit: (code) => exits.push(code), restartDelayMs: 50 });
  t.after(() => app.stop());
  const port = app.port;
  await waitFor(() => app.portalAttach.state().state === 'attached', { timeoutMs: 5000, message: 'attached' });

  const st = (await request(port, 'GET', '/api/state', { token: ADMIN })).json;
  const p = st.process;
  assert.equal(p.pid, process.pid);
  for (const k of ['startedAt', 'uptimeSec', 'rssMB', 'heapMB', 'cpuPercent']) assert.equal(typeof p[k], 'number', k);
  assert.ok(p.rssMB > 1 && p.heapMB > 0 && p.cpuPercent >= 0);
  assert.equal(p.node, process.version);
  assert.equal(p.platform, process.platform);
  assert.equal(p.configPath, file);
  assert.match(p.configRevision, /^[0-9a-f]{16}$/);
  assert.equal(p.configSource, null);
  assert.equal(st.host.portalAttach.state, 'attached');
  assert.equal(st.host.portalAttach.container, CID.slice(0, 12));
  assert.equal(st.host.portalAttach.network, 'domofon-egress');
  assert.equal(st.host.portalAttach.attachCount, 1);
  assert.ok('preventIdleSleep' in st.host && 'mdns' in st.host, 'the old host keys stay');
  const vs = (await request(port, 'GET', '/api/state', { token: VIEW })).json;
  assert.equal('process' in vs, false);
  assert.equal('host' in vs, false);
  // cpuPercent of a second call (SSE fan-out) is still a number
  assert.equal(typeof (await request(port, 'GET', '/api/state', { token: ADMIN })).json.process.cpuPercent, 'number');

  const logs = (await request(port, 'GET', '/api/admin/logs?limit=1000', { token: ADMIN })).json;
  assert.ok(logs.lines.some((l) => /^Domofon hub .* – konfiguracja: /.test(l.msg)));
  assert.ok(logs.lines.some((l) => l.name === 'portal' && /podłączono kontener feedface0123/.test(l.msg)));
  noSecret(JSON.stringify(logs), 'logs');

  const r = await request(port, 'POST', '/api/admin/restart', { token: ADMIN });
  assert.equal(r.status, 202);
  await waitFor(() => exits.length === 1, { timeoutMs: 5000, message: 'exit called' });
  assert.deepEqual(exits, [0]);
  assert.equal(app.portalAttach.state().state, 'stopped');
  assert.ok(log.lines.some((l) => /Restart na żądanie \(api:127\.0\.0\.1\)/.test(l)));
  assert.ok(log.lines.some((l) => /Zatrzymano\./.test(l)), 'graceful stop before exit');
  await assert.rejects(request(port, 'GET', '/healthz'), 'the server is closed');
  // a second request while stopping does not schedule another restart
  assert.equal(app.requestRestart({ source: 'x' }), false);
});

test('in process: an applied PUT /api/admin/config restarts (onRestart hook gets source and reason)', async (t) => {
  const dir = tmpDir(t, 'domofon-app-portal-');
  const file = writeHubConfig(dir, { portal: false });
  const calls = [];
  const app = await startApp({ configPath: file, log: memoryLogger('info'), bus: createBus(), onRestart: (x) => calls.push(x), restartDelayMs: 20 });
  t.after(() => app.stop());
  assert.equal(app.portalAttach.state().enabled, false);
  assert.equal((await request(app.port, 'GET', '/api/state', { token: ADMIN })).json.host.portalAttach.state, 'stopped');
  const w = await request(app.port, 'PUT', '/api/admin/config', { token: ADMIN, body: { patch: { ui: { autoCloseSec: 33 } }, source: 'portal' } });
  assert.equal(w.status, 200);
  assert.equal(w.json.restarting, true);
  await waitFor(() => calls.length === 1, { timeoutMs: 3000, message: 'onRestart' });
  assert.deepEqual(calls, [{ source: 'portal', reason: 'config' }]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ui.autoCloseSec, 33);
});

test('spawned main.js: CLI status, pair approve --scopes admin, then PUT config -> graceful exit 0; POST restart -> exit 0', { timeout: 60000 }, async (t) => {
  const dir = tmpDir(t, 'domofon-app-portal-');
  const fd = fakeDocker(t);
  const file = writeHubConfig(dir, { docker: fd.bin });
  const hub = await spawnHub(t, file);
  const base = `http://127.0.0.1:${hub.port}`;
  await waitFor(async () => (await request(hub.port, 'GET', '/api/state', { token: ADMIN })).json.host.portalAttach.state === 'attached', { timeoutMs: 8000, message: 'attached' });

  const s = await runCli(['status', '--config', file, '--hub', base]);
  assert.equal(s.code, 0, s.all);
  assert.match(s.out, /Portal Usług \(portal-attach\): kontener mostka podłączony \(kontener feedface0123, sieć domofon-egress, podłączeń: 1, ostatnie \d{4}-/);
  assert.match(s.out, new RegExp(`Proces huba: pid ${hub.child.pid}, działa \\d+ s, pamięć [\\d.]+ MB \\(sterta [\\d.]+ MB\\), CPU [\\d.]+%, Node v\\d+`));
  assert.match(s.out, /Konfiguracja huba: rewizja [0-9a-f]{16} \(/);
  noSecret(s.all, 'cli status');

  // the Portal bridge pairs as an admin client: pair approve <code> --scopes admin
  const req = await request(hub.port, 'POST', '/api/pair/request', { headers: { Host: 'host.docker.internal' }, body: { name: 'Portal Usług', kind: 'web' } });
  assert.equal(req.status, 200);
  const ok = await runCli(['pair', 'approve', req.json.code, '--scopes', 'admin', '--config', file, '--hub', base]);
  assert.equal(ok.code, 0, ok.all);
  assert.match(ok.out, /jako klienta web-[0-9a-f]{4}, uprawnienia: admin\./);
  assert.match(ok.out, /uprawnienie admin daje pełny dostęp/);
  const tokRes = await request(hub.port, 'GET', `/api/pair/status/${req.json.requestId}`);
  const bridgeToken = tokRes.json.token;
  assert.ok(bridgeToken);
  const g = await request(hub.port, 'GET', '/api/admin/config', { token: bridgeToken });
  assert.equal(g.status, 200);
  noSecret(g.text, 'GET /api/admin/config');

  const w = await request(hub.port, 'PUT', '/api/admin/config', {
    token: bridgeToken,
    headers: { 'X-Domofon-Actor': 'portal:anna' },
    body: { patch: { ui: { autoCloseSec: 44 } }, source: 'portal', baseRevision: g.json.revision },
  });
  assert.equal(w.status, 200, w.text);
  assert.equal(w.json.restarting, true);
  const ex = await Promise.race([hub.exited, new Promise((r) => setTimeout(() => r('timeout'), 10000))]);
  assert.deepEqual(ex, { code: 0, signal: null }, hub.output());
  const out = hub.output();
  assert.match(out, /Konfiguracja zapisana \(źródło: portal, api:web-[0-9a-f]{4}\(portal:anna\)@127\.0\.0\.1\)/);
  assert.match(out, /Restart po zmianie konfiguracji \(portal\)/);
  assert.match(out, /Zatrzymano\./);
  noSecret(out, 'hub output');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.ui.autoCloseSec, 44);
  assert.equal(disk._meta.source, 'portal');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(dir).filter((n) => /^config\.json\.bak-\d+$/.test(n)).length, 1);

  // "launchd" starts it again: it runs with the new config and reports its source
  const hub2 = await spawnHub(t, file);
  const st2 = (await request(hub2.port, 'GET', '/api/state', { token: ADMIN })).json;
  assert.equal(st2.process.configSource, 'portal');
  assert.equal(st2.process.configRevision, disk._meta.revision);
  assert.equal((await request(hub2.port, 'GET', '/api/config', { token: ADMIN })).json.ui.autoCloseSec, 44);
  const r = await request(hub2.port, 'POST', '/api/admin/restart', { token: ADMIN, headers: { 'X-Domofon-Actor': 'cli-test' } });
  assert.equal(r.status, 202);
  const ex2 = await Promise.race([hub2.exited, new Promise((res) => setTimeout(() => res('timeout'), 10000))]);
  assert.deepEqual(ex2, { code: 0, signal: null }, hub2.output());
  assert.match(hub2.output(), /Restart na żądanie \(api:admin\(cli-test\)@127\.0\.0\.1\)/);
  assert.ok(!/Otrzymano/.test(hub2.output()), 'no signal was involved');
  noSecret(hub2.output(), 'hub output');
  // the fake docker only ever saw the allowed commands
  for (const c of fd.calls()) assert.ok(['network inspect', 'network create', 'ps -q', 'inspect --type', 'network connect'].includes(c.argv.slice(0, 2).join(' ')), c.argv.join(' '));
});
