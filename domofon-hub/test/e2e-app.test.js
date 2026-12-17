// HTTP end-to-end test of the whole hub (DESIGN.md §10 "HTTP e2e").
//
// Spawns the real app (`node src/main.js --config <tmp>`) with:
//   - three lavfi cameras (red / green / blue) and the real ffmpeg,
//   - B's mock Hikvision (Digest auth, callStatus, door PUT),
//   - B's mock config-ui-x (Homebridge UI) with a garage-door accessory "Brama",
//   - B's mock Samsung TV (REST launch + visibility) as a samsung-tizen display,
//   - a webhook display (§12.4) pointing at a local sink,
//   - B's mock MQTT broker (with credentials),
//   - a tiny notify endpoint,
//   - extra clients (§12.1: a view-only client and the samsung-tv client), pairing (§12.2),
//   - a fake dns-sd via discovery.command (§12.3) and a fake caffeinate on PATH (§12.6).
// Every mock listens on 127.0.0.1 with port 0; the app itself uses server.port 0 and the
// test reads the chosen port from its log. Nothing here contacts a LAN address.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMockHikvision } from './mocks/hikvision.js';
import { startMockHomebridgeUi, makeGarageService } from './mocks/homebridge-ui.js';
import { startMockTv } from './mocks/samsung-tv.js';
import { startMockMqtt } from './mocks/mqtt-broker.js';
import { startMockHap, makeHapBridge, makeHapGarage } from './mocks/hap.js';
import { listen, closeServer, trackSockets, waitFor, sleep } from './mocks/util.js';
import { startApp } from '../src/main.js';
import { createBus } from '../src/events.js';
import { memoryLogger } from '../src/log.js';
import { makeFakeBinDir, writeFakeDaemon, readLog, pidsFromLog, killAll } from './mocks/fake-bin.js';

const FFMPEG = process.env.FFMPEG_PATH || (fs.existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg');
const HAVE_FFMPEG = spawnSync(FFMPEG, ['-version'], { stdio: 'ignore' }).status === 0;
const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));
const DOOR_XML = '<RemoteControlDoor><cmd>open</cmd></RemoteControlDoor>';

// ---------------------------------------------------------------- helpers

/** PIDs of live ffmpeg processes whose parent is `ppid`. */
function ffmpegChildren(ppid) {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' });
  const out = [];
  for (const line of String(r.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m && Number(m[2]) === ppid && /ffmpeg/.test(m[3])) out.push(Number(m[1]));
  }
  return out;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Minimal SSE client: collects parsed events; `wait(pred)` resolves with the first match. */
function openSse(url) {
  const events = [];
  let buf = '';
  let status = null;
  let res0 = null;
  const req = http.get(url, (res) => {
    res0 = res;
    status = res.statusCode;
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let event = 'message';
        let data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue;
        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch {
          parsed = data;
        }
        events.push({ event, data: parsed, raw: data });
      }
    });
    res.on('error', () => {});
  });
  req.on('error', () => {});
  return {
    events,
    get status() {
      return status;
    },
    get contentType() {
      return res0 ? res0.headers['content-type'] : null;
    },
    wait(pred, timeoutMs, message) {
      return waitFor(() => events.find(pred), { timeoutMs, stepMs: 20, message });
    },
    close() {
      req.destroy();
    },
  };
}

/** GET `url` and resolve with the first `n` bytes (then abort). */
function readFirstBytes(url, n, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let got = 0;
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`no ${n} bytes from ${url.replace(/\/stream\/[^/]+\//, '/stream/***/')} within ${timeoutMs} ms`));
    }, timeoutMs);
    const req = http.get(url, (res) => {
      res.on('data', (c) => {
        chunks.push(c);
        got += c.length;
        if (got >= n) {
          clearTimeout(timer);
          const data = Buffer.concat(chunks);
          req.destroy();
          resolve({ status: res.statusCode, headers: res.headers, data });
        }
      });
      res.on('end', () => {
        clearTimeout(timer);
        resolve({ status: res.statusCode, headers: res.headers, data: Buffer.concat(chunks) });
      });
      res.on('error', () => {});
    });
    req.on('error', (err) => {
      if (got < n) {
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

/** Resolves after `ms` without keeping the event loop alive. */
function idle(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

function tsPid(buf, off = 0) {
  return ((buf[off + 1] & 0x1f) << 8) | buf[off + 2];
}

/** Records every request (method, url, headers, body); answers 200 "ok". */
async function startNotifySink() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8'), at: Date.now() });
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 2 });
      res.end('ok');
    });
  });
  const sockets = trackSockets(server);
  const port = await listen(server);
  return { port, hits, close: () => closeServer(server, sockets) };
}

function runMain(configPath, env = {}) {
  const child = spawn(process.execPath, [MAIN, '--config', configPath], {
    env: { ...process.env, DOMOFON_LOG_LEVEL: 'debug', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  let exitInfo = null;
  const exited = new Promise((resolve) =>
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal };
      resolve(exitInfo);
    }),
  );
  return {
    child,
    exited,
    output: () => out,
    get exitInfo() {
      return exitInfo;
    },
  };
}

// ---------------------------------------------------------------- the test

test(
  'e2e: main.js with lavfi cameras, mock Hikvision, config-ui-x, TV, MQTT and notify',
  { timeout: 120000, skip: !HAVE_FFMPEG && 'ffmpeg not found' },
  async (t) => {
    // Distinct, recognisable secrets (all must stay out of logs and public JSON).
    const token = crypto.randomBytes(24).toString('base64url');
    const hikPass = `HikPass-${crypto.randomBytes(6).toString('hex')}`;
    const hbPass = `HbPass-${crypto.randomBytes(6).toString('hex')}`;
    const mqttPass = `MqttPass-${crypto.randomBytes(6).toString('hex')}`;
    const notifyKey = `NotifyKey-${crypto.randomBytes(6).toString('hex')}`;
    const hookKey = `HookKey-${crypto.randomBytes(6).toString('hex')}`;
    const hookBearer = `HookBearer-${crypto.randomBytes(6).toString('hex')}`;
    const viewToken = crypto.randomBytes(24).toString('base64url');
    const tvToken = crypto.randomBytes(24).toString('base64url');
    const secrets = { token, hikPass, hbPass, mqttPass, notifyKey, hookKey, hookBearer, viewToken, tvToken };

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-e2e-'));
    const hlsDir = path.join(dir, 'hls');
    const cleanups = [];
    t.after(async () => {
      for (const fn of cleanups.reverse()) {
        try {
          await fn();
        } catch {
          /* best effort */
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const hik = await startMockHikvision({ username: 'admin', password: hikPass, status: 'idle' });
    cleanups.push(() => hik.close());
    const ui = await startMockHomebridgeUi({
      username: 'admin',
      password: hbPass,
      accessories: [makeGarageService({ uniqueId: 'gate-uid-1', name: 'Brama', current: 1, target: 1 })],
    });
    cleanups.push(() => ui.close());
    const tv = await startMockTv({ appId: 'DomofonApp.Domofon', powerState: 'on' });
    cleanups.push(() => tv.close());
    const broker = await startMockMqtt({ username: 'domofon', password: mqttPass });
    cleanups.push(() => broker.close());
    const sink = await startNotifySink();
    cleanups.push(() => sink.close());
    const hook = await startNotifySink(); // webhook display (§12.4)
    cleanups.push(() => hook.close());
    // fake dns-sd (discovery.command) and fake caffeinate (on PATH): they only log their argv
    const fb = makeFakeBinDir('domofon-e2e-bin-');
    const dnsLog = path.join(fb.dir, 'dns-sd.log');
    const cafLog = path.join(fb.dir, 'caffeinate.log');
    const fakeDnsSd = writeFakeDaemon(fb.dir, 'fake-dns-sd', { logFile: dnsLog });
    writeFakeDaemon(fb.dir, 'caffeinate', { logFile: cafLog });
    cleanups.push(() => {
      killAll([...pidsFromLog(dnsLog), ...pidsFromLog(cafLog)]);
      fb.cleanup();
    });

    const cooldownSec = 3;
    const cfgPath = path.join(dir, 'config.json');
    const config = {
      server: { port: 0, bind: '127.0.0.1', token, publicUrl: 'http://127.0.0.1:8090' },
      cameras: [
        { id: 'furtka', name: 'Furtka', url: 'lavfi:color=c=red:s=320x180:r=10' },
        { id: 'brama', name: 'Brama wjazdowa', url: 'lavfi:color=c=green:s=320x180:r=10' },
        { id: 'drzwi', name: 'Drzwi wejściowe', url: 'lavfi:color=c=blue:s=320x180:r=10' },
      ],
      mosaic: {
        width: 640,
        height: 360,
        fps: 10,
        bitrateKbps: 400,
        segmentSec: 1,
        listSize: 5,
        mode: 'on-demand',
        idleStopSec: 600,
        hlsDir,
        ffmpegPath: FFMPEG,
      },
      hikvision: { host: '127.0.0.1', port: hik.port, https: false, username: 'admin', password: hikPass, timeoutMs: 3000 },
      door: { type: 'hikvision', doorNo: 1, label: 'Otwórz furtkę' },
      gate: {
        type: 'homebridge-ui',
        label: 'Brama',
        confirm: true,
        mode: 'toggle',
        homebridgeUi: { url: ui.url, username: 'admin', password: hbPass, accessory: 'Brama' },
      },
      ring: {
        cooldownSec,
        sources: [
          { type: 'hikvision-callstatus', endpoint: 'callStatus', intervalMs: 300 },
          { type: 'webhook' },
          { type: 'mqtt', url: broker.url, username: 'domofon', password: mqttPass, topic: 'hikvision/+/call_state', match: 'ring' },
        ],
      },
      // §12.4: two displays get every ring in parallel
      displays: [
        {
          type: 'samsung-tizen',
          id: 'samsung',
          name: 'Samsung TV',
          host: '127.0.0.1',
          appId: 'DomofonApp.Domofon',
          wsFallback: false,
          // extras read by SamsungTv (kept by config.js): the mock's ports and plain ws
          restPort: tv.restPort,
          wsPort: tv.wsPort,
          wsScheme: 'ws',
          tokenFile: path.join(dir, 'state', 'tv-token.txt'),
        },
        {
          type: 'webhook',
          id: 'ha',
          name: 'Home Assistant',
          method: 'POST',
          url: `http://127.0.0.1:${hook.port}/api/webhook/domofon?key=${hookKey}`,
          headers: { Authorization: `Bearer ${hookBearer}` },
          body: '{"cast":"salon"}',
        },
      ],
      clients: [
        { id: 'viewer', name: 'Tablet', kind: 'web', token: viewToken, scopes: ['view'] },
        { id: 'samsung-tv', name: 'Samsung TV', kind: 'tizen', token: tvToken, scopes: ['view', 'control'] },
      ],
      discovery: { mdns: true, command: [fakeDnsSd, '-R', '{title}', '{type}', 'local', '{port}', 'v=1', 'path=/api'] },
      host: { preventIdleSleep: true },
      notify: { onRing: [{ method: 'GET', url: `http://127.0.0.1:${sink.port}/doorbell?key=${notifyKey}` }] },
      ui: { title: 'Domofon', autoCloseSec: 180, stream: 'hls', debug: false },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), { mode: 0o600 });

    const app = runMain(cfgPath, { PATH: fb.envPath });
    const seenFfmpeg = new Set();
    cleanups.push(async () => {
      if (!app.exitInfo) {
        app.child.kill('SIGTERM');
        await Promise.race([app.exited, idle(10000)]);
        if (!app.exitInfo) app.child.kill('SIGKILL');
      }
      for (const pid of seenFfmpeg) if (alive(pid)) process.kill(pid, 'SIGKILL');
    });
    const sampleFfmpeg = () => {
      if (!app.exitInfo) for (const pid of ffmpegChildren(app.child.pid)) seenFfmpeg.add(pid);
    };

    // ---- startup: the port is chosen by the OS (server.port 0) and logged
    const port = Number(
      (await waitFor(
        () => {
          if (app.exitInfo) throw new Error(`main.js exited early (${JSON.stringify(app.exitInfo)}):\n${app.output()}`);
          const m = /Nasłuchuję na http:\/\/127\.0\.0\.1:(\d+)/.exec(app.output());
          return m && m[1];
        },
        { timeoutMs: 15000, stepMs: 50, message: 'main.js listening' },
      )),
    );
    assert.ok(port > 0);
    const base = `http://127.0.0.1:${port}`;
    const H = { 'X-Domofon-Token': token };
    const getJson = async (p, headers = H) => {
      const r = await fetch(base + p, { headers });
      return { status: r.status, headers: r.headers, text: await r.text() };
    };
    const post = async (p, body) => {
      const r = await fetch(base + p, {
        method: 'POST',
        headers: { ...H, 'Content-Type': 'application/json' },
        body: body === undefined ? '' : JSON.stringify(body),
      });
      const text = await r.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: r.status, headers: r.headers, json, text };
    };
    const state = async () => JSON.parse((await getJson('/api/state')).text);

    // ---- /healthz is public
    {
      const r = await getJson('/healthz', {});
      assert.equal(r.status, 200);
      const j = JSON.parse(r.text);
      assert.equal(j.ok, true);
      assert.match(j.version, /^\d+\.\d+\.\d+/);
    }

    // ---- 401 without (or with a wrong) token
    {
      assert.equal((await getJson('/api/state', {})).status, 401);
      assert.deepEqual(JSON.parse((await getJson('/api/state', {})).text), { error: 'unauthorized' });
      assert.equal((await getJson('/api/state', { 'X-Domofon-Token': `${token.slice(0, -1)}x` })).status, 401);
      assert.equal((await getJson('/api/config', {})).status, 401);
      assert.equal((await getJson(`/stream/${'x'.repeat(token.length)}/index.m3u8`, {})).status, 401);
      const r = await fetch(`${base}/api/door/open`, { method: 'POST' });
      assert.equal(r.status, 401);
      await r.text();
      assert.equal(hik.doorOpens.length, 0, 'an unauthorised request never reaches the intercom');
    }

    // ---- /api/config: public data only (the token appears only inside the stream paths)
    {
      const r = await getJson('/api/config');
      assert.equal(r.status, 200);
      const j = JSON.parse(r.text);
      assert.equal(j.stream.hls, `/stream/${token}/index.m3u8`);
      assert.equal(j.stream.ts, `/stream/${token}/live.ts`);
      assert.equal(j.stream.preferred, 'hls');
      assert.deepEqual(j.ui, { title: 'Domofon', autoCloseSec: 180, stream: 'hls', debug: false });
      assert.deepEqual(
        j.cameras.map((c) => [c.id, c.name, c.slot, c.enabled]),
        [
          ['furtka', 'Furtka', 0, true],
          ['brama', 'Brama wjazdowa', 1, true],
          ['drzwi', 'Drzwi wejściowe', 2, true],
        ],
      );
      assert.equal(j.door.type, 'hikvision');
      assert.equal(j.gate.type, 'homebridge-ui');
      assert.equal(j.gate.confirm, true);
      for (const [name, value] of Object.entries(secrets)) {
        if (name === 'token') continue;
        assert.ok(!r.text.includes(value), `/api/config leaks ${name}`);
      }
      const { stream, ...rest } = j;
      assert.equal(Object.keys(stream).sort().join(','), 'hls,preferred,ts');
      const restText = JSON.stringify(rest);
      assert.ok(!restText.includes(token), '/api/config carries the token outside stream.*');
      assert.ok(!/lavfi|admin/.test(restText), '/api/config leaks camera URLs or user names');
      for (const p of [hik.port, ui.port, tv.restPort, tv.wsPort, broker.port, sink.port, hook.port]) {
        assert.ok(!restText.includes(`:${p}`), `/api/config leaks an integration endpoint (port ${p})`);
      }
    }

    // ---- §12.3 discovery and §12.6 idle-sleep helpers run with the real port / hub pid
    {
      await waitFor(() => readLog(dnsLog).length >= 1 && readLog(cafLog).length >= 1, { timeoutMs: 5000, message: 'helpers started' });
      assert.equal(readLog(dnsLog)[0].split(' ').slice(1).join(' '), `-R Domofon _domofon._tcp local ${port} v=1 path=/api`);
      assert.equal(readLog(cafLog)[0].split(' ').slice(1).join(' '), `-i -w ${app.child.pid}`);
      const info = await getJson('/api/info', {});
      assert.equal(info.status, 200);
      assert.deepEqual(JSON.parse(info.text), { service: 'domofon', name: 'Domofon', version: JSON.parse(info.text).version, api: 1, pairing: true });
      for (const value of Object.values(secrets)) assert.ok(!info.text.includes(value), '/api/info leaks a secret');
      const adm = JSON.parse((await getJson('/api/state')).text);
      assert.equal(adm.host.preventIdleSleep.state, 'running');
      assert.equal(adm.host.mdns.state, 'running');
    }

    // ---- §12.1 scopes: the view-only client may look but not act
    {
      const V = { 'X-Domofon-Token': viewToken, 'Content-Type': 'application/json' };
      const st = await getJson('/api/state', V);
      assert.equal(st.status, 200);
      const sj = JSON.parse(st.text);
      assert.ok(!('clients' in sj) && !('pairing' in sj) && !('host' in sj), 'admin-only keys hidden from view clients');
      const cfgV = JSON.parse((await getJson('/api/config', V)).text);
      assert.equal(cfgV.stream.hls, `/stream/${viewToken}/index.m3u8`, "the viewer's own token in its stream path");
      assert.ok(!JSON.stringify(cfgV).includes(token), 'the admin token never reaches another client');
      for (const [p, need] of [
        ['/api/door/open', 'control'],
        ['/api/gate/toggle', 'control'],
        ['/api/gate/open', 'control'],
        ['/api/gate/close', 'control'],
        ['/api/ring', 'ring'],
        ['/api/mosaic/start', 'admin'],
      ]) {
        const r = await fetch(base + p, { method: 'POST', headers: V, body: '{"confirm":true}' });
        assert.equal(r.status, 403, p);
        assert.deepEqual(await r.json(), { error: 'forbidden', need });
      }
      assert.equal(hik.doorOpens.length, 0, 'a forbidden door request never reaches the intercom');
      assert.equal(ui.puts.length, 0, 'a forbidden gate request never reaches config-ui-x');
      assert.deepEqual(JSON.parse((await getJson('/api/me', { 'X-Domofon-Token': tvToken })).text), {
        id: 'samsung-tv',
        name: 'Samsung TV',
        kind: 'tizen',
        scopes: ['view', 'control'],
      });
    }

    // ---- §12.2 pairing round trip through the real server
    {
      const rq = await fetch(`${base}/api/pair/request`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Google TV salon', kind: 'android-tv' }) });
      assert.equal(rq.status, 200);
      const { requestId, code, expiresInSec } = await rq.json();
      assert.equal(expiresInSec, 300);
      assert.deepEqual(JSON.parse((await getJson(`/api/pair/status/${requestId}`, {})).text), { state: 'pending' });
      const pend = JSON.parse((await getJson('/api/state')).text).pairing.pending;
      assert.deepEqual(pend.map((x) => [x.name, x.code, x.ip]), [['Google TV salon', code, '127.0.0.1']]);
      const ap = await post('/api/pair/approve', { code });
      assert.equal(ap.status, 200, ap.text);
      const clientId = ap.json.clientId;
      assert.match(clientId, /^android-tv-[0-9a-f]{4}$/);
      const done = JSON.parse((await getJson(`/api/pair/status/${requestId}`, {})).text);
      assert.equal(done.state, 'approved');
      assert.equal(done.clientId, clientId);
      const paired = done.token;
      secrets.pairedToken = paired;
      secrets.pairRequestId = requestId;
      assert.equal((await getJson(`/api/pair/status/${requestId}`, {})).status, 404, 'the token is handed out once');
      const P = { 'X-Domofon-Token': paired };
      assert.equal(JSON.parse((await getJson('/api/me', P)).text).id, clientId);
      assert.equal((await getJson('/api/state', P)).status, 200);
      const ms = await fetch(`${base}/api/mosaic/start`, { method: 'POST', headers: P });
      assert.equal(ms.status, 403);
      await ms.text();
      const file = path.join(dir, 'state', 'clients.json');
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      const fileText = fs.readFileSync(file, 'utf8');
      assert.ok(fileText.includes(clientId) && !fileText.includes(paired), 'clients.json holds the client but not its token');
      const del = await fetch(`${base}/api/clients/${clientId}`, { method: 'DELETE', headers: H });
      assert.deepEqual(await del.json(), { ok: true, id: clientId });
      assert.equal((await getJson('/api/state', P)).status, 401, 'revoked');
    }

    // ---- integrations are wired: ring sources run, the state lists them, no secrets in /api/state
    {
      const s = await waitFor(
        async () => {
          const st = await state();
          const by = Object.fromEntries(st.ring.sources.map((x) => [x.type, x]));
          return by['hikvision-callstatus']?.state === 'running' &&
            by['hikvision-callstatus']?.lastStatus === 'idle' &&
            by.mqtt?.state === 'running' &&
            by.webhook?.state === 'running'
            ? st
            : null;
        },
        { timeoutMs: 10000, stepMs: 100, message: 'ring sources running' },
      );
      assert.equal(s.door.type, 'hikvision');
      assert.equal(s.gate.type, 'homebridge-ui');
      assert.equal(s.tv.enabled, true);
      assert.equal(s.mosaic.running, false, 'on-demand mosaic is idle before the first ring');
      const txt = JSON.stringify(s);
      for (const [name, value] of Object.entries(secrets)) assert.ok(!txt.includes(value), `/api/state leaks ${name}`);
      assert.ok(hik.stats.authOk > 0, 'the poller authenticated with Digest');
      assert.equal(hik.stats.authFailed, 0);
      const conn = broker.connects.find((c) => c.accepted);
      assert.ok(conn, 'the MQTT source connected');
      assert.equal(conn.username, 'domofon');
      assert.ok(broker.subscriptions.some((x) => x.topic === 'hikvision/+/call_state'));
    }

    // ---- SSE: connect first, then ring through the webhook
    const sse = openSse(`${base}/api/events?token=${encodeURIComponent(token)}`);
    cleanups.push(() => sse.close());
    await sse.wait((e) => e.event === 'state', 5000, 'initial SSE state');
    assert.equal(sse.status, 200);
    assert.match(sse.contentType, /^text\/event-stream/);

    const ringAt0 = Date.now();
    {
      const r = await post('/api/ring');
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, { ok: true, accepted: true });
      // cooldown: an immediate second ring is not accepted
      const r2 = await post('/api/ring');
      assert.equal(r2.status, 200);
      assert.deepEqual(r2.json, { ok: true, accepted: false });
    }
    const ringEv = await sse.wait((e) => e.event === 'ring', 5000, 'SSE ring event');
    assert.equal(ringEv.data.source, 'webhook');
    assert.ok(ringEv.data.at >= ringAt0 - 1000);
    assert.equal(sse.events.filter((e) => e.event === 'ring').length, 1, 'the rejected ring is not broadcast');

    // the mock TV gets the REST launch, the state records it
    await waitFor(() => tv.restLaunches.length >= 1, { timeoutMs: 8000, message: 'TV REST launch' });
    assert.equal(tv.restLaunches[0].appId, 'DomofonApp.Domofon');
    assert.equal(tv.restLaunches[0].body, '{}');
    assert.ok(tv.restRequests.some((x) => x.method === 'GET' && /^\/api\/v2\/?$/.test(x.url)), 'isOn() probed the TV first');
    const launched = await waitFor(
      async () => {
        const st = await state();
        return st.tv.lastLaunch && st.tv.lastLaunch.ok ? st : null;
      },
      { timeoutMs: 8000, stepMs: 100, message: 'tv.lastLaunch ok' },
    );
    assert.equal(launched.tv.lastLaunch.method, 'rest');
    assert.equal(launched.tv.reachable, true);
    assert.equal(launched.ring.lastSource, 'webhook');

    // §12.4 fan-out: the webhook display got the same ring
    await waitFor(() => hook.hits.length >= 1, { timeoutMs: 5000, message: 'webhook display call' });
    assert.deepEqual(
      { method: hook.hits[0].method, url: hook.hits[0].url, auth: hook.hits[0].headers.authorization, body: hook.hits[0].body },
      { method: 'POST', url: `/api/webhook/domofon?key=${hookKey}`, auth: `Bearer ${hookBearer}`, body: '{"cast":"salon"}' },
    );
    const fan = await waitFor(
      async () => {
        const st = await state();
        return st.displays.every((d) => d.lastLaunch && d.lastLaunch.ok) ? st : null;
      },
      { timeoutMs: 8000, stepMs: 100, message: 'both displays launched' },
    );
    assert.deepEqual(
      fan.displays.map((d) => [d.id, d.type, d.lastLaunch.method, d.reachable]),
      [
        ['samsung', 'samsung-tizen', 'rest', true],
        ['ha', 'webhook', 'webhook', true],
      ],
    );
    assert.ok(Math.abs(fan.displays[0].lastLaunch.at - fan.displays[1].lastLaunch.at) < 1000, 'launched in parallel');

    // notify fired once for the accepted ring
    await waitFor(() => sink.hits.length >= 1, { timeoutMs: 5000, message: 'notify call' });
    assert.equal(sink.hits[0].method, 'GET');
    assert.equal(sink.hits[0].url, `/doorbell?key=${notifyKey}`);

    // the ring pre-warmed the pipeline; the playlist becomes available
    {
      const st = await state();
      assert.equal(st.mosaic.running, true);
      assert.equal(st.mosaic.reason, 'ring');
      const r = await fetch(`${base}/stream/${token}/index.m3u8`);
      assert.equal(r.status, 200, 'playlist ready');
      assert.match(r.headers.get('content-type'), /mpegurl/i);
      assert.equal(r.headers.get('cache-control'), 'no-cache');
      const m3u8 = await r.text();
      assert.match(m3u8, /^#EXTM3U/);
      const segs = m3u8.match(/seg_\d+\.ts/g) || [];
      assert.ok(segs.length >= 2, `at least 2 segments:\n${m3u8}`);
      const seg = await fetch(`${base}/stream/${token}/${segs[segs.length - 1]}`);
      assert.equal(seg.status, 200);
      const segBuf = Buffer.from(await seg.arrayBuffer());
      assert.ok(segBuf.length >= 188 && segBuf[0] === 0x47, 'segment is MPEG-TS');
      const bad = await fetch(`${base}/stream/${token}/..%2Fconfig.json`);
      assert.equal(bad.status, 404);
      await bad.text();
    }
    sampleFfmpeg();

    // ---- door: exact ISAPI request, then 429 on an immediate repeat
    {
      const r = await post('/api/door/open');
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.ok, true);
      assert.equal(typeof r.json.ms, 'number');
      assert.equal(hik.doorOpens.length, 1);
      assert.equal(hik.doorOpens[0].doorNo, 1);
      assert.equal(hik.doorOpens[0].body, DOOR_XML);
      assert.match(hik.doorOpens[0].contentType, /^application\/xml/);
      const put = hik.requests.filter((x) => x.method === 'PUT');
      assert.ok(put.length >= 1);
      assert.ok(put.every((x) => x.path === '/ISAPI/AccessControl/RemoteControl/door/1'));
      assert.ok(put.some((x) => x.authorized && x.body === DOOR_XML), 'authenticated PUT with the exact XML');

      const r2 = await post('/api/door/open');
      assert.equal(r2.status, 429);
      assert.equal(r2.json.ok, false);
      assert.equal(r2.json.error, 'too-fast');
      assert.ok(Number(r2.headers.get('retry-after')) >= 1);
      assert.equal(hik.doorOpens.length, 1, 'the rate-limited request never reached the intercom');
      const act = await sse.wait((e) => e.event === 'action' && e.data.kind === 'door', 5000, 'SSE door action');
      assert.equal(act.data.ok, true);
      assert.equal(act.data.cmd, 'open');
      assert.match(act.data.source, /^api:/);
    }

    // ---- gate: closed -> toggle sends TargetDoorState=0 to config-ui-x
    {
      const st0 = await waitFor(
        async () => {
          const st = await state();
          return st.gate.state === 'closed' ? st : null;
        },
        { timeoutMs: 8000, stepMs: 100, message: 'gate state closed' },
      );
      assert.equal(st0.gate.resolved, true);
      const r = await post('/api/gate/toggle', { confirm: true });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.ok, true);
      assert.equal(ui.puts.length, 1);
      assert.deepEqual(ui.puts[0], { uniqueId: 'gate-uid-1', body: { characteristicType: 'TargetDoorState', value: 0 } });
      assert.ok(ui.logins.length >= 1 && ui.logins.every((l) => l.ok), 'logged in to config-ui-x');
      const r2 = await post('/api/gate/toggle');
      assert.equal(r2.status, 429);
      assert.equal(ui.puts.length, 1, 'the rate-limited toggle never reached config-ui-x');
      const st = await waitFor(
        async () => {
          const x = await state();
          return x.gate.state === 'open' ? x : null;
        },
        { timeoutMs: 8000, stepMs: 100, message: 'gate state open' },
      );
      assert.equal(st.gate.lastResult.ok, true);
      assert.equal(st.gate.lastResult.cmd, 'toggle');
      const act = await sse.wait((e) => e.event === 'action' && e.data.kind === 'gate', 5000, 'SSE gate action');
      assert.equal(act.data.ok, true);
    }

    // ---- live.ts: progressive MPEG-TS starting with a PAT (PID 0, payload_unit_start)
    {
      const r = await readFirstBytes(`${base}/stream/${token}/live.ts`, 188 * 4, 15000);
      assert.equal(r.status, 200);
      assert.match(r.headers['content-type'], /video\/mp2t/);
      assert.equal(r.data[0], 0x47, 'sync byte');
      assert.equal(tsPid(r.data), 0, 'first packet is the PAT (PID 0)');
      assert.ok(r.data[1] & 0x40, 'payload_unit_start_indicator set');
      for (let off = 0; off + 188 <= r.data.length; off += 188) assert.equal(r.data[off], 0x47, `aligned at ${off}`);
    }

    // ---- snapshot JPEG
    {
      const r = await fetch(`${base}/api/snapshot.jpg`, { headers: H });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('content-type'), 'image/jpeg');
      const jpg = Buffer.from(await r.arrayBuffer());
      assert.ok(jpg.length > 500, `JPEG size ${jpg.length}`);
      assert.equal(jpg[0], 0xff);
      assert.equal(jpg[1], 0xd8);
      assert.equal(jpg[jpg.length - 2], 0xff);
      assert.equal(jpg[jpg.length - 1], 0xd9);
    }
    sampleFfmpeg();

    // ---- a ring from the intercom itself (callStatus idle -> ring), after the cooldown
    {
      const st = await state();
      const waitMs = st.ring.lastRingAt + cooldownSec * 1000 - st.now + 200;
      if (waitMs > 0) await sleep(waitMs);
      const before = tv.restLaunches.length;
      hik.setStatus('ring');
      const ev = await sse.wait((e) => e.event === 'ring' && e.data.source === 'hikvision-callstatus', 8000, 'SSE ring from callStatus');
      assert.ok(ev.data.at > 0);
      hik.setStatus('idle');
      await waitFor(() => tv.restLaunches.length > before, { timeoutMs: 8000, message: 'TV launch after callStatus ring' });
    }

    // ---- and one through MQTT, after the cooldown again
    {
      const st = await state();
      const waitMs = st.ring.lastRingAt + cooldownSec * 1000 - st.now + 200;
      if (waitMs > 0) await sleep(waitMs);
      broker.publish('hikvision/furtka/call_state', 'ring');
      const ev = await sse.wait((e) => e.event === 'ring' && e.data.source === 'mqtt', 8000, 'SSE ring from MQTT');
      assert.ok(ev.data.at > 0);
      const st2 = await state();
      assert.equal(st2.ring.lastSource, 'mqtt');
      await waitFor(() => sink.hits.length >= 3, { timeoutMs: 5000, message: 'notify for every accepted ring' });
    }
    sampleFfmpeg();
    assert.ok(seenFfmpeg.size >= 4, `expected 3 camera + 1 encoder ffmpeg children, saw ${seenFfmpeg.size}`);

    // ---- SIGTERM: clean exit, no ffmpeg left, no secrets in the log
    sse.close();
    app.child.kill('SIGTERM');
    const ex = await Promise.race([app.exited, idle(15000).then(() => null)]);
    assert.ok(ex, `main.js did not exit within 15 s after SIGTERM:\n${app.output().slice(-3000)}`);
    assert.equal(ex.code, 0, app.output().slice(-3000));
    assert.equal(ex.signal, null);
    await waitFor(() => [...seenFfmpeg].every((pid) => !alive(pid)), { timeoutMs: 3000, message: 'ffmpeg children gone' });
    const left = spawnSync('pgrep', ['-f', hlsDir], { encoding: 'utf8' });
    assert.equal(left.stdout.trim(), '', 'no ffmpeg with our hlsDir is left');
    const helpers = [...pidsFromLog(dnsLog), ...pidsFromLog(cafLog)];
    assert.ok(helpers.length >= 2);
    await waitFor(() => helpers.every((pid) => !alive(pid)), { timeoutMs: 3000, message: 'dns-sd and caffeinate gone' });

    const log = app.output();
    // Debug aid: DOMOFON_E2E_LOG=<file> keeps the (redacted) app log.
    if (process.env.DOMOFON_E2E_LOG) fs.writeFileSync(process.env.DOMOFON_E2E_LOG, log, { mode: 0o600 });
    assert.match(log, /Zatrzymano\./);
    assert.match(log, /DZWONEK \(webhook\)/);
    for (const [name, value] of Object.entries(secrets)) {
      assert.ok(!log.includes(value), `the log contains ${name}`);
      assert.ok(!log.includes(encodeURIComponent(value)), `the log contains url-encoded ${name}`);
    }
    assert.ok(!/HikPass-|HbPass-|MqttPass-|NotifyKey-|HookKey-|HookBearer-/.test(log), 'no secret prefix in the log');
  },
);

// Second wiring check, in-process through startApp(): door type "http", gate type "hap", and the
// TV WebSocket fallback with the default token file (<config dir>/state/tv-token.txt). No cameras
// are configured; a ring still starts the encoder, which stop() must clean up.
test(
  'e2e: startApp() with http door, HAP gate and the TV WebSocket fallback',
  { timeout: 60000, skip: !HAVE_FFMPEG && 'ffmpeg not found' },
  async (t) => {
    const token = crypto.randomBytes(24).toString('base64url');
    const doorKey = `DoorKey-${crypto.randomBytes(6).toString('hex')}`;
    const doorBearer = `DoorBearer-${crypto.randomBytes(6).toString('hex')}`;
    const pin = '031-45-154';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-e2e2-'));
    const hlsDir = path.join(dir, 'hls');
    const cleanups = [];
    t.after(async () => {
      for (const fn of cleanups.reverse()) {
        try {
          await fn();
        } catch {
          /* best effort */
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const hap = await startMockHap({ pin, accessories: [makeHapBridge('Mostek 0001'), makeHapGarage({ aid: 2, name: 'Brama' })] });
    cleanups.push(() => hap.close());
    // REST launches never make the app visible -> the hub must fall back to the WebSocket API.
    const tv = await startMockTv({ appId: 'DomofonApp.Domofon', ignoreRestLaunches: Infinity, ws: { token: 'mock-tv-token-e2e' } });
    cleanups.push(() => tv.close());
    const doorSink = await startNotifySink();
    cleanups.push(() => doorSink.close());

    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        server: { port: 0, bind: '127.0.0.1', token },
        cameras: [{ url: '' }, { url: '' }, { url: '' }],
        mosaic: { width: 320, height: 180, fps: 10, bitrateKbps: 200, hlsDir, ffmpegPath: FFMPEG },
        door: {
          type: 'http',
          http: {
            method: 'POST',
            url: `http://127.0.0.1:${doorSink.port}/relay/open?key=${doorKey}`,
            headers: { Authorization: `Bearer ${doorBearer}` },
            body: '{"relay":1}',
          },
        },
        gate: { type: 'hap', mode: 'toggle', hap: { host: '127.0.0.1', port: hap.port, pin, accessory: 'Brama' } },
        ring: { cooldownSec: 0, sources: [{ type: 'webhook' }] },
        tv: {
          host: '127.0.0.1',
          restPort: tv.restPort,
          wsPort: tv.wsPort,
          wsScheme: 'ws',
          wsFallback: true,
          timings: { pollMs: 30, visibleTimeoutMs: 600, retryAfterMs: 300, wsConnectTimeoutMs: 2000, wsReplyTimeoutMs: 500, wsVisibleTimeoutMs: 1000 },
        },
        discovery: { mdns: false },
      }),
      { mode: 0o600 },
    );

    const log = memoryLogger('debug');
    const app = await startApp({ configPath: cfgPath, log, bus: createBus() });
    let stopped = false;
    cleanups.push(async () => {
      if (!stopped) await app.stop();
    });
    const base = `http://127.0.0.1:${app.port}`;
    const H = { 'X-Domofon-Token': token, 'Content-Type': 'application/json' };
    const post = async (p, body = '') => {
      const r = await fetch(base + p, { method: 'POST', headers: H, body });
      return { status: r.status, json: await r.json() };
    };
    const state = async () => (await fetch(`${base}/api/state`, { headers: H })).json();

    // ring -> REST launch fails to show the app -> WebSocket ed.apps.launch, token stored 0600
    assert.deepEqual((await post('/api/ring')).json, { ok: true, accepted: true });
    await waitFor(() => tv.wsLaunches.length >= 1, { timeoutMs: 8000, message: 'TV WebSocket launch' });
    assert.deepEqual(
      { appId: tv.wsLaunches[0].appId, action_type: tv.wsLaunches[0].action_type },
      { appId: 'DomofonApp.Domofon', action_type: 'DEEP_LINK' },
    );
    assert.ok(tv.restLaunches.length >= 1, 'REST was tried first');
    assert.equal(tv.wsConnections[0].name, 'Domofon');
    const st = await waitFor(
      async () => {
        const x = await state();
        return x.tv.lastLaunch ? x : null;
      },
      { timeoutMs: 8000, stepMs: 50, message: 'tv.lastLaunch' },
    );
    assert.equal(st.tv.lastLaunch.method, 'ws');
    assert.equal(st.tv.lastLaunch.ok, true, JSON.stringify(st.tv.lastLaunch));
    // backward compatibility (§12.4): the tv block became the default samsung-tizen display
    assert.deepEqual(
      st.displays.map((x) => [x.id, x.type, x.name, x.lastLaunch && x.lastLaunch.method]),
      [['samsung', 'samsung-tizen', 'Samsung TV', 'ws']],
    );
    assert.equal(app.discovery.state().state, 'disabled');
    assert.equal(app.power.state().state, 'disabled', 'preventIdleSleep is off by default');
    const tokenFile = path.join(dir, 'state', 'tv-token.txt');
    assert.equal(fs.readFileSync(tokenFile, 'utf8').trim(), 'mock-tv-token-e2e', 'default token file next to the config');
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);

    // http door: the configured request, verbatim
    const d = await post('/api/door/open');
    assert.equal(d.status, 200, JSON.stringify(d.json));
    assert.equal(doorSink.hits.length, 1);
    assert.equal(doorSink.hits[0].method, 'POST');
    assert.equal(doorSink.hits[0].url, `/relay/open?key=${doorKey}`);
    assert.equal(doorSink.hits[0].headers.authorization, `Bearer ${doorBearer}`);
    assert.equal(doorSink.hits[0].body, '{"relay":1}');

    // HAP gate: closed -> TargetDoorState (aid 2, iid 10) = 0, with the PIN header
    const g = await post('/api/gate/toggle', '{"confirm":true}');
    assert.equal(g.status, 200, JSON.stringify(g.json));
    assert.deepEqual(hap.writes, [{ aid: 2, iid: 10, value: 0 }]);
    assert.ok(hap.requests.length > 0 && hap.requests.every((r) => r.authorization === pin));
    await waitFor(async () => (await state()).gate.state === 'open', { timeoutMs: 5000, stepMs: 50, message: 'HAP gate open' });

    stopped = true;
    await app.stop();
    const left = spawnSync('pgrep', ['-f', hlsDir], { encoding: 'utf8' });
    assert.equal(left.stdout.trim(), '', 'no encoder ffmpeg left behind');
    const text = log.lines.join('\n');
    assert.match(text, /Zatrzymano\./);
    for (const [name, value] of Object.entries({ token, doorKey, doorBearer, pin, wsToken: 'mock-tv-token-e2e' })) {
      assert.ok(!text.includes(value), `the log contains ${name}`);
    }
  },
);
