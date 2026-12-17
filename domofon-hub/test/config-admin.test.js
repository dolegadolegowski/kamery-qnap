// GET/PUT /api/admin/config logic (DESIGN.md §13.2.3, §13.2.4) on temp config files: deep-merge
// rules, $keep, absent secrets, forbidden keys, 409/422/dryRun/unchanged, the atomic 0600 write
// with _meta and 5 rotating backups, and that no response ever carries a secret.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigAdmin, mergePatch, checkPatch, PatchError, maskConfig, secretFlags, writeConfigAtomic, isKeep } from '../src/core/config-admin.js';
import { normalizeConfig, configRevision, loadConfig, readConfigFile } from '../src/config.js';
import { memoryLogger } from '../src/log.js';

const TOKEN = 'cfgadmin-admin-token-0123456789abcd';
const TV_TOKEN = 'cfgadmin-tv-token-0123456789abcdefg';
const SECRETS = {
  cam: 'Cam-Pass-111',
  hik: 'Hik-Pass-222',
  hb: 'Hb-Pass-333',
  otp: 'Otp-Sec-444',
  mqttUrl: 'Mqtt-Pass-555',
  mqtt: 'Mqtt-Pass-666',
  notifyPath: 'Notify-Tok-777',
  notifyHdr: 'Notify-Hdr-888',
  pin: '031-45-154',
};
const ALL_SECRETS = [TOKEN, TV_TOKEN, ...Object.values(SECRETS)];

function baseRaw(dir) {
  return {
    server: { token: TOKEN, port: 0, bind: '127.0.0.1', publicUrl: 'http://127.0.0.1:18090' },
    cameras: [
      { id: 'furtka', name: 'Furtka', url: `rtsp://cam:${SECRETS.cam}@127.0.0.1:1554/a` },
      { id: 'brama', name: 'Brama', url: 'lavfi:color=c=green:s=320x240:r=5' },
      { id: 'drzwi', name: 'Drzwi', url: '' },
    ],
    mosaic: { hlsDir: path.join(dir, 'hls') },
    hikvision: { host: '127.0.0.1', port: 1, username: 'admin', password: SECRETS.hik },
    door: { type: 'hikvision', doorNo: 1 },
    gate: {
      type: 'homebridge-ui',
      homebridgeUi: { url: 'http://127.0.0.1:1', username: 'hb', password: SECRETS.hb, otp: SECRETS.otp },
      hap: { pin: SECRETS.pin },
    },
    ring: {
      cooldownSec: 25,
      sources: [
        { type: 'hikvision-callstatus' },
        { type: 'webhook' },
        { type: 'mqtt', url: `mqtt://u:${SECRETS.mqttUrl}@127.0.0.1:1883`, password: SECRETS.mqtt, topic: 't/+/x' },
      ],
    },
    tv: { host: '127.0.0.1', restPort: 1, wsFallback: true },
    notify: { onRing: [{ method: 'GET', url: `http://127.0.0.1:1/hook/${SECRETS.notifyPath}`, headers: { Authorization: `Bearer ${SECRETS.notifyHdr}` } }] },
    clients: [{ id: 'samsung-tv', kind: 'tizen', token: TV_TOKEN, scopes: ['view', 'control'] }],
    discovery: { mdns: false },
    host: { preventIdleSleep: false },
    extraUnknown: { keep: 1 },
  };
}

function tmpConfig(t, raw, { comment = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-cfgadmin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const r = raw || baseRaw(dir);
  fs.writeFileSync(file, `${comment ? '// komentarz użytkownika\n' : ''}${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
  const { cfg } = loadConfig(file);
  const log = memoryLogger('debug');
  const ca = new ConfigAdmin({ file, cfg, log });
  return { dir, file, raw: r, cfg, ca, log };
}

const noSecrets = (text, what) => {
  for (const s of ALL_SECRETS) assert.ok(!String(text).includes(s), `${what} leaks a secret (${s.slice(0, 4)}…)`);
};
const mode = (f) => fs.statSync(f).mode & 0o777;
const backups = (dir) => fs.readdirSync(dir).filter((n) => /^config\.json\.bak-\d+$/.test(n)).sort();

// ------------------------------------------------------------------------------------------ merge

test('mergePatch: objects merge, scalars replace, null deletes (default again), the input is not changed', (t) => {
  const { raw } = tmpConfig(t);
  const before = JSON.stringify(raw);
  const m = mergePatch(raw, { mosaic: { fps: 10, mode: 'always' }, ui: { title: 'Brama' }, extraUnknown: null, door: { label: null } });
  assert.equal(JSON.stringify(raw), before);
  assert.equal(m.mosaic.fps, 10);
  assert.equal(m.mosaic.mode, 'always');
  assert.equal(m.mosaic.hlsDir, raw.mosaic.hlsDir, 'other keys of a merged object stay');
  assert.deepEqual(m.ui, { title: 'Brama' });
  assert.equal('extraUnknown' in m, false);
  assert.equal('label' in m.door, false);
  assert.equal(normalizeConfig(m, { dir: '/tmp' }).door.label, 'Otwórz furtkę');
  assert.equal(m.server.token, TOKEN, 'untouched keys stay');
});

test('mergePatch: arrays replace; $keep in a replaced array refers to the same index (mqtt password)', (t) => {
  const { raw } = tmpConfig(t);
  const m = mergePatch(raw, {
    ring: { sources: [{ type: 'webhook' }, { type: 'mqtt', url: 'mqtt://127.0.0.1:1883', password: { $keep: true }, topic: 'a/b' }] },
    mosaic: { extraEncoderArgs: ['-threads', '2'] },
  });
  assert.equal(m.ring.sources.length, 2);
  assert.deepEqual(m.ring.sources[0], { type: 'webhook' });
  // index 1 of the current list is the webhook source: it has no password, so the key is dropped
  assert.equal('password' in m.ring.sources[1], false);
  const keep = mergePatch(raw, { ring: { sources: [{ type: 'hikvision-callstatus' }, { type: 'webhook' }, { type: 'mqtt', url: 'mqtt://127.0.0.1:1883', password: { $keep: true }, topic: 'a/b' }] } });
  assert.equal(keep.ring.sources[2].password, SECRETS.mqtt);
  assert.equal(keep.ring.cooldownSec, 25);
  assert.deepEqual(m.mosaic.extraEncoderArgs, ['-threads', '2']);
});

test('mergePatch: cameras merge element-wise by id; $keep / absent url keeps it; null url = no camera', (t) => {
  const { raw } = tmpConfig(t);
  const m = mergePatch(raw, {
    cameras: [
      { id: 'brama', name: 'Brama wjazdowa', transport: 'udp' },
      { id: 'furtka', url: { $keep: true }, name: 'Wejście' },
      { id: 'drzwi', url: 'lavfi:color=c=blue:s=320x240:r=5' },
    ],
  });
  assert.deepEqual(m.cameras.map((c) => c.id), ['furtka', 'brama', 'drzwi'], 'order and slots stay');
  assert.equal(m.cameras[0].url, raw.cameras[0].url);
  assert.equal(m.cameras[0].name, 'Wejście');
  assert.equal(m.cameras[1].url, raw.cameras[1].url, 'absent url keeps it');
  assert.equal(m.cameras[1].transport, 'udp');
  assert.equal(m.cameras[2].url, 'lavfi:color=c=blue:s=320x240:r=5');
  const off = mergePatch(raw, { cameras: [{ id: 'furtka', url: null }] });
  assert.equal(off.cameras[0].url, '', 'null = no camera');
  assert.equal(off.cameras[0].name, 'Furtka');
  // cameras without ids in the file are matched by their slot ids
  const anon = { ...raw, cameras: [{ url: 'lavfi:a' }, { url: 'lavfi:b' }, { url: '' }] };
  const a2 = mergePatch(anon, { cameras: [{ id: 'brama', url: 'lavfi:c' }] });
  assert.deepEqual(a2.cameras.map((c) => c.url), ['lavfi:a', 'lavfi:c', '']);
  assert.equal(a2.cameras.length, 3);
});

test('mergePatch: displays by id, seeded from the tv block, new ids appended, {id,$remove:true} removes', (t) => {
  const { raw, cfg } = tmpConfig(t);
  assert.equal(raw.displays, undefined);
  const m = mergePatch(raw, {
    displays: [
      { id: 'samsung', launchOnRing: false },
      { id: 'google-tv', type: 'android-adb', host: '127.0.0.1', component: 'pl.domofon.tv/.MainActivity', wakeIfOff: true },
    ],
  }, cfg);
  assert.equal(m.displays.length, 2);
  assert.equal(m.displays[0].type, 'samsung-tizen');
  assert.equal(m.displays[0].wsFallback, true, 'the tv block settings are kept');
  assert.equal(m.displays[0].restPort, 1);
  assert.equal(m.displays[0].launchOnRing, false);
  assert.equal(m.displays[1].id, 'google-tv');
  const n = normalizeConfig(m, { dir: '/tmp/x' });
  assert.deepEqual(n.displays.map((d) => [d.id, d.type, d.launchOnRing]), [['samsung', 'samsung-tizen', false], ['google-tv', 'android-adb', true]]);
  assert.equal(n.displays[0].tokenFile, '/tmp/x/state/tv-token.txt', 'same token file as the tv block');
  const r = mergePatch(m, { displays: [{ id: 'samsung', $remove: true }, { id: 'nope', $remove: true }] }, n);
  assert.deepEqual(r.displays.map((d) => d.id), ['google-tv']);
});

test('checkPatch: server.token, clients and _meta are refused (400 forbidden-key), markers are strict', () => {
  const bad = (patch) => {
    try {
      checkPatch(patch);
    } catch (err) {
      assert.ok(err instanceof PatchError);
      assert.equal(err.status, 400);
      return err.body;
    }
    return null;
  };
  assert.deepEqual(bad({ server: { token: 'x'.repeat(30) } }), { error: 'forbidden-key', key: 'server.token' });
  assert.deepEqual(bad({ server: { token: { $keep: true } } }), { error: 'forbidden-key', key: 'server.token' });
  assert.deepEqual(bad({ server: null }), { error: 'forbidden-key', key: 'server.token' });
  assert.deepEqual(bad({ clients: [] }), { error: 'forbidden-key', key: 'clients' });
  assert.deepEqual(bad({ _meta: {} }), { error: 'forbidden-key', key: '_meta' });
  assert.equal(bad(null).error, 'bad-patch');
  assert.equal(bad([]).error, 'bad-patch');
  assert.equal(bad({ hikvision: { password: { $keep: true, x: 1 } } }).error, 'bad-patch');
  assert.equal(bad({ hikvision: { password: { $keep: false } } }).error, 'bad-patch');
  assert.equal(bad({ mosaic: { $set: 1 } }).path, 'mosaic.$set');
  assert.equal(bad({ ring: { sources: [{ id: 'x', $remove: true }] } }).error, 'bad-patch', '$remove only in cameras/displays');
  assert.equal(bad({ displays: [{ id: 'x', $remove: true, host: 'h' }] }).error, 'bad-patch');
  assert.equal(bad(JSON.parse('{"mosaic":{"__proto__":{"polluted":1}}}')).error, 'bad-patch');
  let deep = { v: 1 };
  for (let i = 0; i < 40; i++) deep = { a: deep };
  assert.equal(bad({ ui: deep }).error, 'bad-patch');
  assert.equal(bad({ server: { publicUrl: 'http://127.0.0.1:8090' }, hikvision: { password: { $keep: true } }, displays: [{ id: 'x', $remove: true }] }), null);
  assert.equal(({}).polluted, undefined);
  assert.equal(isKeep({ $keep: true }), true);
  assert.equal(isKeep({ $keep: 'true' }), false);
});

// ------------------------------------------------------------------------------------------ GET

test('read(): revision, secrets map, every secret value null, no server.token / client tokens', (t) => {
  const { ca, cfg } = tmpConfig(t);
  const r = ca.read();
  assert.equal(r.status, 200);
  const b = r.body;
  assert.match(b.revision, /^[0-9a-f]{16}$/);
  assert.equal(b.revision, configRevision(cfg));
  assert.equal(b.loadedRevision, b.revision);
  assert.equal(b.restartPending, false);
  assert.equal(b.source, null);
  assert.equal(b.updatedAt, null);
  const text = JSON.stringify(b);
  noSecrets(text, 'GET /api/admin/config');
  assert.equal('token' in b.config.server, false);
  assert.ok(b.config.clients.every((c) => !('token' in c)));
  assert.deepEqual(b.config.cameras.map((c) => c.url), [null, null, null]);
  assert.equal(b.config.hikvision.password, null);
  assert.equal(b.config.gate.homebridgeUi.password, null);
  assert.equal(b.config.gate.homebridgeUi.otp, null);
  assert.equal(b.config.gate.hap.pin, null);
  assert.equal(b.config.ring.sources[2].password, null);
  assert.ok(!b.config.ring.sources[2].url.includes(SECRETS.mqttUrl));
  assert.equal(b.config.notify.onRing[0].url, null);
  assert.equal(b.config.notify.onRing[0].headers.Authorization, null);
  assert.equal(b.config._meta, undefined);
  assert.deepEqual(b.config.extraUnknown, { keep: 1 }, 'unknown keys are shown');
  assert.equal(b.config.mosaic.fps, 15, 'effective values (defaults applied)');
  assert.deepEqual([b.config.door.enabled, b.config.gate.enabled], [true, true], 'hub 1.3.0: the switches with their default');
  assert.deepEqual(b.secrets, {
    'cameras.furtka.url': true,
    'cameras.brama.url': true,
    'cameras.drzwi.url': false,
    'hikvision.password': true,
    'gate.homebridgeUi.password': true,
    'gate.homebridgeUi.otp': true,
    'gate.hap.pin': true,
    'ring.sources.2.password': true,
    'notify.onRing.0.url': true,
  });
  assert.deepEqual(secretFlags(cfg), b.secrets);
  noSecrets(JSON.stringify(maskConfig(cfg)), 'maskConfig');
});

test('read(): unreadable or invalid file -> 500 without file content', (t) => {
  const { ca, file } = tmpConfig(t);
  fs.writeFileSync(file, `{ "server": { "token": "${TOKEN}" `);
  const r = ca.read();
  assert.equal(r.status, 500);
  assert.equal(r.body.error, 'config-unreadable');
  noSecrets(JSON.stringify(r.body), 'unreadable');
  fs.writeFileSync(file, JSON.stringify({ server: { token: TOKEN }, cameras: [] }));
  const inv = ca.read();
  assert.equal(inv.status, 500);
  assert.equal(inv.body.error, 'config-invalid');
  assert.ok(inv.body.problems.some((p) => /cameras/.test(p)));
});

// ------------------------------------------------------------------------------------------ PUT

test('apply: dryRun and spelled-out defaults never touch the file; a real change is written atomically', async (t) => {
  const { ca, file, dir, log } = tmpConfig(t);
  const original = fs.readFileSync(file, 'utf8');
  const rev0 = ca.read().body.revision;

  // the values the Portal form sends even when they equal the defaults: no effective change
  const same = await ca.apply({ patch: { mosaic: { fps: 15, mode: 'on-demand', bitrateKbps: 4000 }, ui: { autoCloseSec: 180 }, hikvision: { password: { $keep: true } }, door: { label: '' } }, source: 'portal' });
  assert.deepEqual(same, { status: 200, body: { ok: true, revision: rev0, unchanged: true } });
  const dry0 = await ca.apply({ patch: { mosaic: { fps: 15 } }, dryRun: true, source: 'portal' });
  assert.deepEqual(dry0.body, { ok: true, revision: rev0, changed: false, sections: [] });
  const dry1 = await ca.apply({ patch: { mosaic: { fps: 10 }, hikvision: { password: 'New-Hik-999' } }, dryRun: true, source: 'portal' });
  assert.equal(dry1.status, 200);
  assert.equal(dry1.body.changed, true);
  assert.deepEqual(dry1.body.sections, ['hikvision', 'mosaic']);
  assert.notEqual(dry1.body.revision, rev0);
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'dryRun/unchanged leave the file alone');
  assert.deepEqual(backups(dir), []);

  const w = await ca.apply({ patch: { mosaic: { fps: 10 }, hikvision: { password: 'New-Hik-999' } }, source: 'portal', baseRevision: rev0, by: 'api:web-1a2b(portal:u1)@127.0.0.1' });
  assert.equal(w.status, 200);
  assert.equal(w.restart, true);
  assert.equal(w.source, 'portal');
  assert.equal(w.body.ok, true);
  assert.equal(w.body.revision, dry1.body.revision, 'dryRun predicted the revision');
  assert.equal(mode(file), 0o600);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes('komentarz użytkownika'), 'comments are lost, as with the CLI');
  const onDisk = JSON.parse(text);
  assert.equal(onDisk.hikvision.password, 'New-Hik-999');
  assert.equal(onDisk.mosaic.fps, 10);
  assert.deepEqual(onDisk.extraUnknown, { keep: 1 }, 'unknown keys kept');
  assert.equal(onDisk.server.token, TOKEN);
  assert.equal(onDisk.clients[0].token, TV_TOKEN);
  assert.equal(onDisk.tv.host, '127.0.0.1', 'the raw tv block is kept (no derived displays written)');
  assert.equal(onDisk.displays, undefined);
  assert.equal(onDisk.mosaic.width, undefined, 'defaults are not baked into the file');
  assert.equal(onDisk._meta.revision, w.body.revision);
  assert.equal(onDisk._meta.source, 'portal');
  assert.ok(Math.abs(onDisk._meta.updatedAt - Date.now()) < 5000);
  // the backup is the previous file, mode 0600
  const b = backups(dir);
  assert.equal(b.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, b[0]), 'utf8'), original);
  assert.equal(mode(path.join(dir, b[0])), 0o600);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), [], 'no temp file left');
  // GET reflects it; the running process still has the old revision
  const g = ca.read().body;
  assert.equal(g.revision, w.body.revision);
  assert.equal(g.source, 'portal');
  assert.equal(g.updatedAt, onDisk._meta.updatedAt);
  assert.equal(g.restartPending, true);
  assert.equal(g.loadedRevision, rev0);
  // the file is a valid hub config, and _meta survives loadConfig (revision recomputed, same value)
  const { cfg } = loadConfig(file);
  assert.equal(configRevision(cfg), w.body.revision);
  assert.ok(log.lines.some((l) => /Konfiguracja zapisana \(źródło: portal, api:web-1a2b\(portal:u1\)@127\.0\.0\.1\): rewizja [0-9a-f]{16} → [0-9a-f]{16}; zmienione: hikvision, mosaic/.test(l)));
  noSecrets(log.lines.join('\n'), 'log');
  assert.ok(!log.lines.join('\n').includes('New-Hik-999'));
});

test('apply: 409 on a stale baseRevision, 422 with Polish problems that quote no values, 400 on bad fields', async (t) => {
  const { ca, file } = tmpConfig(t);
  const original = fs.readFileSync(file, 'utf8');
  const rev = ca.read().body.revision;
  const stale = await ca.apply({ patch: { mosaic: { fps: 10 } }, baseRevision: '0000000000000000' });
  assert.deepEqual(stale, { status: 409, body: { error: 'conflict', revision: rev } });
  const staleDry = await ca.apply({ patch: { mosaic: { fps: 10 } }, baseRevision: 'nope', dryRun: true });
  assert.equal(staleDry.status, 409);

  const badPw = 'rtsp://user:Bad/Pass-x9@127.0.0.1/a';
  const inv = await ca.apply({ patch: { mosaic: { fps: 0 }, cameras: [{ id: 'brama', url: badPw }], gate: { type: 'hap', hap: { host: '127.0.0.1', port: 1, pin: '12345' } } } });
  assert.equal(inv.status, 422);
  assert.equal(inv.body.error, 'invalid-config');
  assert.ok(inv.body.problems.length >= 3, JSON.stringify(inv.body.problems));
  assert.ok(inv.body.problems.some((p) => /^mosaic\.fps: wartość musi wynosić co najmniej 1$/.test(p)));
  assert.ok(inv.body.problems.some((p) => /^gate\.hap\.pin: wymagany PIN/.test(p)));
  assert.ok(inv.body.problems.some((p) => /^cameras\[1\]\.url: adres nie daje się jednoznacznie odczytać/.test(p)));
  const pt = JSON.stringify(inv.body);
  assert.ok(!pt.includes('Bad/Pass-x9') && !pt.includes('12345'), 'no value in the problems');

  for (const [opts, field] of [
    [{ patch: {}, dryRun: 'yes' }, 'dryRun'],
    [{ patch: {}, baseRevision: 5 }, 'baseRevision'],
    [{ patch: {}, source: 7 }, 'source'],
  ]) {
    assert.deepEqual(await ca.apply(opts), { status: 400, body: { error: 'bad-request', field } });
  }
  assert.equal((await ca.apply({ patch: { clients: [] } })).body.error, 'forbidden-key');
  assert.equal((await ca.apply({ patch: { cameras: [{ name: 'no id' }] } })).body.error, 'bad-patch');
  assert.equal((await ca.apply({})).body.error, 'bad-patch', 'no patch at all');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('checkPatch: only the Portal-mapped paths (PATCHABLE) may be patched; programs, argv and file locations are refused', () => {
  const key = (patch) => {
    try {
      checkPatch(patch);
    } catch (err) {
      assert.ok(err instanceof PatchError);
      return err.body.error === 'forbidden-key' ? err.body.key : `${err.body.error}:${err.body.path}`;
    }
    return null;
  };
  const refused = {
    'discovery.command': { discovery: { mdns: true, command: ['/bin/sh', '-c', 'echo x'] } },
    'mosaic.ffmpegPath': { mosaic: { ffmpegPath: '/tmp/evil' } },
    'mosaic.hlsDir': { mosaic: { hlsDir: '/tmp/x' } },
    'mosaic.extraEncoderArgs': { mosaic: { extraEncoderArgs: ['-f'] } },
    'host.caffeinatePath': { host: { preventIdleSleep: true, caffeinatePath: '/tmp/evil' } },
    portal: { portal: { enabled: true, attach: { docker: '/tmp/evil' } } },
    'displays[0].adbPath': { displays: [{ id: 'android-tv', type: 'android-adb', host: '10.0.0.9', adbPath: '/tmp/evil' }] },
    'displays[0].adbHome': { displays: [{ id: 'android-tv', adbHome: '/tmp/x' }] },
    'displays[0].tokenFile': { displays: [{ id: 'samsung', tokenFile: '/tmp/x' }] },
    'displays[0].url': { displays: [{ id: 'webhook', url: 'http://127.0.0.1:1/' }] },
    tv: { tv: { tokenFile: '/tmp/x' } },
    notify: { notify: { onRing: [{ url: 'http://127.0.0.1:1/' }] } },
    'door.http': { door: { type: 'http', http: { url: 'http://127.0.0.1:1/' } } },
    'gate.http': { gate: { http: { open: { url: 'http://127.0.0.1:1/' } } } },
    'gate.homebridgeUi.otp': { gate: { homebridgeUi: { otp: '123456' } } },
    'server.bind': { server: { bind: '0.0.0.0' } },
    'server.port': { server: { port: 8091 } },
    'server.allowedHosts': { server: { allowedHosts: ['evil.example'] } },
    'ui.title': { ui: { title: 'x' } },
    'hikvision.timeoutMs': { hikvision: { timeoutMs: 1 } },
    'ring.sources[0].url': { ring: { sources: [{ type: 'mqtt', url: 'mqtt://127.0.0.1:1', password: { $keep: true } }] } },
    'cameras[0].slot': { cameras: [{ id: 'furtka', slot: 2 }] },
    extraUnknown: { extraUnknown: 1 },
  };
  for (const [want, patch] of Object.entries(refused)) assert.equal(key(patch), want, JSON.stringify(patch));
  // wrong shapes: a whole section deleted/replaced, an object where one value belongs, new CLI-only types
  assert.equal(key({ gate: null }), 'bad-patch:gate');
  assert.equal(key({ mosaic: 5 }), 'bad-patch:mosaic');
  assert.equal(key({ discovery: { mdns: { a: 1 } } }), 'bad-patch:discovery.mdns');
  assert.equal(key({ cameras: { id: 'furtka' } }), 'bad-patch:cameras');
  assert.equal(key({ displays: [{ id: 'hook', type: 'webhook' }] }), 'bad-patch:displays[0].type');
  assert.equal(key({ ring: { sources: [{ type: 'mqtt' }] } }), 'bad-patch:ring.sources[0].type');
  // everything portalToHub() emits is accepted
  const portal = {
    cameras: [{ id: 'furtka', name: 'F', transport: 'udp', url: 'rtsp://127.0.0.1/a' }, { id: 'brama', url: null }, { id: 'drzwi', url: { $keep: true } }],
    mosaic: { mode: 'always', width: 1280, height: 720, fps: 10, bitrateKbps: 2000, encoder: 'libx264', idleStopSec: 30 },
    hikvision: { host: 'h', port: 443, https: true, username: 'u', password: 'p' },
    door: { type: 'hikvision', enabled: false, doorNo: 2, label: null },
    ring: { cooldownSec: 10, sources: [{ $keep: true }, { type: 'webhook' }, { type: 'hikvision-callstatus', endpoint: 'callStatus' }] },
    gate: { type: 'hap', enabled: true, label: 'B', confirm: false, mode: 'garage', homebridgeUi: { url: 'http://h:8581', username: 'u', password: 'p', accessory: 'B' }, hap: { host: 'h', port: 1, pin: '111-22-333' } },
    displays: [
      { id: 'samsung', type: 'samsung-tizen', name: 'Samsung TV', host: 'h', appId: 'A.B', launchOnRing: true, wsFallback: true, wsName: 'Domofon' },
      { id: 'android-tv', type: 'android-adb', name: 'Google TV', host: 'h', component: 'a/.B', wakeIfOff: true, launchWhenOff: true, launchOnRing: true },
      { id: 'old', $remove: true },
    ],
    server: { publicUrl: 'http://127.0.0.1:8090' },
    ui: { autoCloseSec: 0 },
    host: { preventIdleSleep: false },
    discovery: { mdns: false },
  };
  assert.equal(key(portal), null);
  assert.equal(key({ gate: { $keep: true }, ring: { sources: { $keep: true } } }), null);
});

test('apply: camera URLs over the API must be rtsp(s)/http(s) (lavfi:/file: stay CLI-only, 422)', async (t) => {
  const { ca, file } = tmpConfig(t);
  const original = fs.readFileSync(file, 'utf8');
  for (const url of ['lavfi:color,metadata=mode=print:file=/tmp/x', 'file:/etc/hosts', 'LAVFI:color', ' file:/x', 'ftp://127.0.0.1/a']) {
    const r = await ca.apply({ patch: { cameras: [{ id: 'drzwi', url }] }, dryRun: true });
    assert.equal(r.status, 422, url);
    assert.equal(r.body.error, 'invalid-config');
    assert.match(r.body.problems[0], /^cameras\[drzwi\]\.url: przez API dozwolone tylko adresy rtsp/);
    assert.ok(!JSON.stringify(r.body).includes('/tmp/x') && !JSON.stringify(r.body).includes('hosts'), 'no value quoted');
  }
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  for (const url of ['rtsp://127.0.0.1:1554/b', 'RTSPS://127.0.0.1/b', 'https://127.0.0.1/cam.mjpg', '', null]) {
    const r = await ca.apply({ patch: { cameras: [{ id: 'drzwi', url }] }, dryRun: true });
    assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.body)}`);
  }
  // an existing lavfi camera (written with the CLI) is kept when the patch does not touch its URL
  const keep = await ca.apply({ patch: { cameras: [{ id: 'brama', name: 'Brama 2', url: { $keep: true } }] } });
  assert.equal(keep.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).cameras[1].url, 'lavfi:color=c=green:s=320x240:r=5');
});

test('apply: moving a credential to another endpoint needs the credential again (422), clearing it does not', async (t) => {
  const { ca, file } = tmpConfig(t);
  const original = fs.readFileSync(file, 'utf8');
  const problem = async (patch) => {
    const r = await ca.apply({ patch, dryRun: true });
    return r.status === 422 ? r.body.problems.join(' | ') : r.status;
  };
  // intercom: host, port and https all count; the stored password is never sent to the new address
  assert.match(await problem({ hikvision: { host: '127.0.0.9' } }), /^hikvision\.host: zmiana adresu.*hikvision\.password/);
  assert.match(await problem({ hikvision: { port: 8443 } }), /hikvision\.host/);
  assert.match(await problem({ hikvision: { https: true } }), /hikvision\.host/);
  assert.match(await problem({ hikvision: { host: '127.0.0.9', password: { $keep: true } } }), /hikvision\.host/);
  assert.equal(await problem({ hikvision: { host: '127.0.0.9', password: 'Typed-Again-1' } }), 200);
  assert.equal(await problem({ hikvision: { host: '127.0.0.1', username: 'other' } }), 200, 'same endpoint');
  assert.equal(await problem({ hikvision: { host: 'LOCALHOST', password: 'x1234' }, door: { type: 'none' }, ring: { sources: [{ type: 'webhook' }] } }), 200);
  // Homebridge: the origin counts (a path change is fine); OTP set → only via the CLI
  const { ca: ca2 } = tmpConfig(t, (() => {
    const r = baseRaw(os.tmpdir());
    delete r.gate.homebridgeUi.otp;
    return r;
  })());
  const p2 = async (patch) => {
    const r = await ca2.apply({ patch, dryRun: true });
    return r.status === 422 ? r.body.problems.join(' | ') : r.status;
  };
  assert.match(await p2({ gate: { homebridgeUi: { url: 'http://192.0.2.66:8581' } } }), /^gate\.homebridgeUi\.url: zmiana adresu Homebridge/);
  assert.match(await p2({ gate: { homebridgeUi: { url: 'https://127.0.0.1:1' } } }), /gate\.homebridgeUi\.url/);
  assert.equal(await p2({ gate: { homebridgeUi: { url: 'http://127.0.0.1:1/ui/' } } }), 200, 'same origin');
  assert.equal(await p2({ gate: { homebridgeUi: { url: 'http://192.0.2.66:8581', password: 'New-Hb-1' } } }), 200);
  assert.equal(await p2({ gate: { type: 'none', homebridgeUi: { url: null } } }), 200, 'clearing the address is fine');
  assert.match(await problem({ gate: { homebridgeUi: { url: 'http://192.0.2.66:8581', password: 'New-Hb-1' } } }), /OTP/);
  // HAP: host or port with a stored PIN (the base config has a PIN and no host yet)
  assert.match(await problem({ gate: { type: 'hap', hap: { host: '192.0.2.7', port: 51826 } } }), /^gate\.hap\.host: .*gate\.hap\.pin/);
  assert.equal(await problem({ gate: { type: 'hap', hap: { host: '192.0.2.7', port: 51826, pin: '111-22-333' } } }), 200);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  for (const s of ALL_SECRETS) assert.ok(!(await problem({ hikvision: { host: '127.0.0.9' } })).includes(s));
});

test('apply: concurrent PUTs are serialized (the second with the same baseRevision gets 409)', async (t) => {
  const { ca } = tmpConfig(t);
  const rev = ca.read().body.revision;
  const [a, b] = await Promise.all([
    ca.apply({ patch: { mosaic: { fps: 10 } }, baseRevision: rev, source: 'a' }),
    ca.apply({ patch: { mosaic: { fps: 12 } }, baseRevision: rev, source: 'b' }),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 409);
  assert.equal(b.body.revision, a.body.revision);
});

test('apply: the last 5 backups are kept; the source label is sanitized; a symlinked config is written through', async (t) => {
  const { ca, file, dir } = tmpConfig(t);
  const bidi = String.fromCodePoint(0x202e);
  for (let i = 0; i < 7; i++) {
    const r = await ca.apply({ patch: { mosaic: { fps: 5 + i } }, source: `portal${bidi}\u0007 ${'x'.repeat(100)}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  const b = backups(dir);
  assert.equal(b.length, 5);
  for (const n of b) assert.equal(mode(path.join(dir, n)), 0o600);
  // the newest backup holds the previous version (fps 10), the oldest kept one fps 6
  const fpsOf = (n) => JSON.parse(readConfigFile(path.join(dir, n)).text.replace(/^\/\/.*\n/, '')).mosaic.fps;
  const byAge = b.map((n) => [Number(n.split('-').pop()), n]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
  assert.deepEqual(byAge.map(fpsOf), [6, 7, 8, 9, 10]);
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'))._meta;
  assert.equal(meta.source.length <= 64, true);
  assert.ok(meta.source.startsWith('portal x'));
  assert.ok(!meta.source.includes(bidi));

  // symlink: the target file is replaced, the link stays
  const real = path.join(dir, 'real');
  fs.mkdirSync(real);
  fs.renameSync(file, path.join(real, 'config.json'));
  fs.symlinkSync(path.join(real, 'config.json'), file);
  const r = await ca.apply({ patch: { mosaic: { fps: 13 } } });
  assert.equal(r.status, 200);
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.equal(JSON.parse(fs.readFileSync(path.join(real, 'config.json'), 'utf8')).mosaic.fps, 13);
  assert.equal(backups(real).length, 1);
});

test('apply: an invalid current file can be repaired without baseRevision; writeConfigAtomic creates new files 0600', async (t) => {
  const { ca, file, raw, dir } = tmpConfig(t);
  const broken = { ...raw, mosaic: { ...raw.mosaic, fps: 'many' } };
  fs.writeFileSync(file, JSON.stringify(broken));
  assert.equal(ca.read().status, 500);
  assert.equal((await ca.apply({ patch: { mosaic: { fps: 15 } }, baseRevision: 'abc' })).status, 409);
  const fixed = await ca.apply({ patch: { mosaic: { fps: 15 } } });
  assert.equal(fixed.status, 200);
  assert.equal(ca.read().status, 200);
  const nf = path.join(dir, 'new.json');
  writeConfigAtomic(nf, { a: 1 });
  assert.equal(mode(nf), 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(nf, 'utf8')), { a: 1 });
});
