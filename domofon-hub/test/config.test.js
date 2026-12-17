import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeConfig,
  loadConfig,
  generateToken,
  publicConfig,
  ConfigError,
  stripJsonComments,
  resolveConfigPath,
} from '../src/config.js';
import { redact, clearSecrets } from '../src/log.js';

const TOKEN = 'tok_abcdefghijklmnopqrstuvwxyz012345';

function minimal(over = {}) {
  return {
    server: { token: TOKEN, ...(over.server || {}) },
    cameras: over.cameras || [
      { id: 'furtka', name: 'Furtka', url: 'rtsp://admin:Sekret123@127.0.0.1:554/s1' },
      { id: 'brama', name: 'Brama wjazdowa', url: 'lavfi:color=c=green:s=640x360:r=15' },
      { id: 'drzwi', name: 'Drzwi wejściowe', url: '' },
    ],
    door: over.door || { type: 'none' },
    gate: over.gate || { type: 'none' },
    ring: over.ring || { sources: [{ type: 'webhook' }] },
    ...Object.fromEntries(Object.entries(over).filter(([k]) => !['server', 'cameras', 'door', 'gate', 'ring'].includes(k))),
  };
}

function problemsOf(raw) {
  try {
    normalizeConfig(raw);
  } catch (err) {
    assert.ok(err instanceof ConfigError, 'expected ConfigError');
    assert.ok(Array.isArray(err.problems));
    return err.problems;
  }
  assert.fail('expected ConfigError');
}

test('defaults are applied', () => {
  const cfg = normalizeConfig(minimal(), { dir: '/tmp/cfgdir' });
  assert.equal(cfg.server.port, 8090);
  assert.equal(cfg.server.bind, '0.0.0.0');
  assert.match(cfg.server.publicUrl, /^http:\/\/[^/]+:8090$/);
  assert.deepEqual(
    { ...cfg.mosaic, hlsDir: undefined },
    {
      width: 1920,
      height: 1080,
      fps: 15,
      encoder: 'libx264',
      bitrateKbps: 4000,
      segmentSec: 1,
      listSize: 5,
      mode: 'on-demand',
      idleStopSec: 90,
      staleMs: 4000,
      connectTimeoutMs: 15000,
      hlsDir: undefined,
      ffmpegPath: 'ffmpeg',
      extraEncoderArgs: [],
      vaapiDevice: '/dev/dri/renderD128',
    },
  );
  assert.equal(cfg.mosaic.hlsDir, path.join(os.tmpdir(), 'domofon-hls-8090'));
  assert.equal(cfg.cameras.length, 3);
  assert.deepEqual(
    cfg.cameras.map((c) => [c.id, c.slot, c.transport]),
    [
      ['furtka', 0, 'tcp'],
      ['brama', 1, 'tcp'],
      ['drzwi', 2, 'tcp'],
    ],
  );
  assert.equal(cfg.door.label, 'Otwórz furtkę');
  assert.equal(cfg.gate.label, 'Brama');
  assert.equal(cfg.gate.confirm, true);
  assert.equal(cfg.gate.mode, 'toggle');
  assert.equal(cfg.ring.cooldownSec, 25);
  assert.equal(cfg.tv.appId, 'DomofonApp.Domofon');
  assert.equal(cfg.tv.launchOnRing, true);
  assert.equal(cfg.tv.wsFallback, false);
  assert.equal(cfg.tv.wsName, 'Domofon');
  assert.equal(cfg.tv.tokenFile, path.join('/tmp/cfgdir', 'state', 'tv-token.txt'));
  assert.deepEqual(cfg.notify.onRing, []);
  assert.deepEqual(
    { title: cfg.ui.title, autoCloseSec: cfg.ui.autoCloseSec, stream: cfg.ui.stream, debug: cfg.ui.debug },
    { title: 'Domofon', autoCloseSec: 180, stream: 'hls', debug: false },
  );
});

test('documented defaults for door/gate types and hikvision requirements', () => {
  const raw = minimal();
  delete raw.door;
  delete raw.gate;
  const problems = problemsOf(raw);
  assert.ok(problems.some((p) => p.startsWith('hikvision.host:')), problems.join('\n'));
  assert.ok(problems.some((p) => p.startsWith('hikvision.password:')));
  assert.ok(problems.some((p) => p.startsWith('gate.homebridgeUi.url:')));
  assert.ok(problems.some((p) => p.startsWith('gate.homebridgeUi.password:')));

  const ok = normalizeConfig({
    ...raw,
    hikvision: { host: '127.0.0.1', username: 'admin', password: 'x1234567' },
    gate: { homebridgeUi: { url: 'http://127.0.0.1:8581/', username: 'admin', password: 'hbpass99' } },
  });
  assert.equal(ok.door.type, 'hikvision');
  assert.equal(ok.door.doorNo, 1);
  assert.equal(ok.hikvision.port, 80);
  assert.equal(ok.hikvision.timeoutMs, 4000);
  assert.equal(ok.gate.type, 'homebridge-ui');
  assert.equal(ok.gate.homebridgeUi.url, 'http://127.0.0.1:8581');
  assert.equal(ok.gate.homebridgeUi.accessory, 'Brama');
  assert.equal(ok.gate.homebridgeUi.otp, null);
});

test('ring sources defaults and validation', () => {
  const raw = minimal({ hikvision: { host: '127.0.0.1', username: 'u', password: 'p1234567' } });
  delete raw.ring;
  const cfg = normalizeConfig(raw);
  assert.deepEqual(
    cfg.ring.sources.map((s) => s.type),
    ['hikvision-callstatus', 'webhook'],
  );
  assert.equal(cfg.ring.sources[0].endpoint, 'callStatus');
  assert.equal(cfg.ring.sources[0].intervalMs, 1000);

  const mq = normalizeConfig(minimal({ ring: { sources: [{ type: 'mqtt', url: 'mqtt://127.0.0.1:1883' }] } }));
  assert.equal(mq.ring.sources[0].topic, 'hikvision/+/call_state');
  assert.equal(mq.ring.sources[0].match, 'ring');

  const problems = problemsOf(
    minimal({ ring: { sources: [{ type: 'mqtt', url: 'http://x', match: '(' }, { type: 'pigeon' }, { endpoint: 'x' }] } }),
  );
  assert.ok(problems.some((p) => p.startsWith('ring.sources[0].url:')));
  assert.ok(problems.some((p) => p.startsWith('ring.sources[0].match:')));
  assert.ok(problems.some((p) => p.startsWith('ring.sources[1].type:')));
  assert.ok(problems.some((p) => p.startsWith('ring.sources[2].type:')));
});

test('token is required, long enough and url-safe', () => {
  assert.ok(problemsOf(minimal({ server: { token: '' } })).some((p) => p.startsWith('server.token:') && p.includes('cli.js token')));
  assert.ok(problemsOf(minimal({ server: { token: 'short' } })).some((p) => p.includes('24 znaki')));
  assert.ok(problemsOf(minimal({ server: { token: 'a'.repeat(30) + '/?#' } })).some((p) => p.startsWith('server.token:')));
  const raw = minimal();
  delete raw.server;
  assert.ok(problemsOf(raw).some((p) => p.startsWith('server.token:')));
});

test('exactly three cameras with supported url schemes', () => {
  const two = minimal({ cameras: [{ url: '' }, { url: '' }] });
  assert.ok(problemsOf(two).some((p) => p.includes('dokładnie 3')));
  const bad = minimal({
    cameras: [{ url: 'ftp://user:Tajne999@host/x' }, { url: 'rtsp://h/x', transport: 'carrier-pigeon' }, { id: 'a b', url: '' }],
  });
  const problems = problemsOf(bad);
  assert.ok(problems.some((p) => p.startsWith('cameras[0].url:')));
  assert.ok(problems.some((p) => p.startsWith('cameras[1].transport:')));
  assert.ok(problems.some((p) => p.startsWith('cameras[2].id:')));
  // problems never quote configured values (they may contain passwords)
  assert.ok(!problems.join('\n').includes('Tajne999'));
  const dup = minimal({ cameras: [{ id: 'x', url: '' }, { id: 'x', url: '' }, { url: '' }] });
  assert.ok(problemsOf(dup).some((p) => p.includes('powtórzony')));
  // defaults for id/name, all schemes accepted
  const cfg = normalizeConfig(
    minimal({ cameras: [{ url: 'rtsps://h/x' }, { url: 'https://h/x.m3u8' }, { url: 'file:/tmp/a.mp4', transport: 'udp' }] }),
  );
  assert.deepEqual(
    cfg.cameras.map((c) => [c.id, c.name, c.transport]),
    [
      ['furtka', 'furtka', 'tcp'],
      ['brama', 'brama', 'tcp'],
      ['drzwi', 'drzwi', 'udp'],
    ],
  );
});

test('URLs whose password cannot be told apart from host/path are rejected (they would leak)', () => {
  const bad = minimal({
    cameras: [
      { url: 'rtsp://localhost:Se/cr3t@127.0.0.1:1/stream' },
      { url: 'rtsp://admin:pa?ss@127.0.0.1/x' },
      { url: 'rtsp://admin:pa#ss@127.0.0.1/x' },
    ],
    notify: { onRing: [{ url: 'http://u:a/b@127.0.0.1/ring' }] },
    ring: { sources: [{ type: 'webhook' }, { type: 'mqtt', url: 'mqtt://u:p/w@127.0.0.1:1883', topic: 't' }] },
  });
  const problems = problemsOf(bad);
  for (const k of ['cameras[0].url', 'cameras[1].url', 'cameras[2].url', 'notify.onRing[0].url', 'ring.sources[1].url']) {
    assert.ok(problems.some((p) => p.startsWith(`${k}:`) && /zakoduj/.test(p)), `${k}: ${problems.join(' | ')}`);
  }
  assert.ok(!/cr3t|pa\?ss|pa#ss/.test(problems.join('\n')), 'problems never quote the URL');
  // percent-encoded passwords are fine and are registered with the redactor in every form
  clearSecrets();
  const cfg = normalizeConfig(
    minimal({ cameras: [{ url: 'rtsp://admin:pa%2Fs%3Fs%23@127.0.0.1:554/Streaming/Channels/102' }, { url: '' }, { url: 'rtsp://cam.local/stream' }] }),
  );
  assert.equal(cfg.cameras[0].url, 'rtsp://admin:pa%2Fs%3Fs%23@127.0.0.1:554/Streaming/Channels/102');
  clearSecrets();
});

test('mosaic validation', () => {
  let problems = problemsOf(minimal({ mosaic: { width: 1918, height: 1080 } }));
  assert.ok(problems.some((p) => p.includes('podzielne przez 4')));
  problems = problemsOf(minimal({ mosaic: { encoder: 'nvenc', mode: 'sometimes', fps: 0, segmentSec: 0.5 } }));
  assert.ok(problems.some((p) => p.startsWith('mosaic.encoder:')));
  assert.ok(problems.some((p) => p.startsWith('mosaic.mode:')));
  assert.ok(problems.some((p) => p.startsWith('mosaic.fps:')));
  problems = problemsOf(minimal({ mosaic: { fps: 15, segmentSec: 0.5 } }));
  assert.ok(problems.some((p) => p.startsWith('mosaic.segmentSec:')));
  problems = problemsOf(minimal({ mosaic: { hlsDir: '/tmp/a:b' } }));
  assert.ok(problems.some((p) => p.startsWith('mosaic.hlsDir:')));
  problems = problemsOf(minimal({ mosaic: { extraEncoderArgs: '-x' } }));
  assert.ok(problems.some((p) => p.startsWith('mosaic.extraEncoderArgs:')));
  const cfg = normalizeConfig(minimal({ server: { port: 9000 }, mosaic: { hlsDir: 'rel/hls', extraEncoderArgs: ['-threads', 2] } }));
  assert.equal(cfg.mosaic.hlsDir, path.resolve('rel/hls'));
  assert.deepEqual(cfg.mosaic.extraEncoderArgs, ['-threads', '2']);
  assert.equal(normalizeConfig(minimal({ server: { port: 9000 } })).mosaic.hlsDir, path.join(os.tmpdir(), 'domofon-hls-9000'));
});

test('door / gate http actions and hap validation', () => {
  let problems = problemsOf(minimal({ door: { type: 'http' }, gate: { type: 'http', http: { open: { url: 'http://127.0.0.1/o' } } } }));
  assert.ok(problems.some((p) => p.startsWith('door.http:')));
  assert.ok(problems.some((p) => p.startsWith('gate.http:')));
  problems = problemsOf(minimal({ gate: { type: 'hap', hap: { host: '127.0.0.1', port: 0, pin: '1234' } } }));
  assert.ok(problems.some((p) => p.startsWith('gate.hap.port:')));
  assert.ok(problems.some((p) => p.startsWith('gate.hap.pin:')));
  const cfg = normalizeConfig(
    minimal({
      door: { type: 'http', http: { url: 'http://127.0.0.1:1/open', headers: { 'X-A': 1 }, body: { a: 1 } } },
      gate: { type: 'http', http: { toggle: { method: 'get', url: 'http://127.0.0.1:1/t' } } },
      notify: { onRing: [{ url: 'http://127.0.0.1:1/doorbell?Furtka' }] },
    }),
  );
  assert.equal(cfg.door.http.method, 'POST');
  assert.deepEqual(cfg.door.http.headers, { 'X-A': '1' });
  assert.equal(cfg.door.http.body, '{"a":1}');
  assert.equal(cfg.gate.http.toggle.method, 'GET');
  assert.equal(cfg.gate.http.open, null);
  assert.equal(cfg.notify.onRing[0].method, 'GET');
  // unused sections are not validated (example placeholders are fine)
  const hb = normalizeConfig(minimal({ gate: { type: 'none', homebridgeUi: { url: '…' }, hap: { pin: '…' } } }));
  assert.equal(hb.gate.type, 'none');
});

test('unknown keys are preserved (integrations may read extras)', () => {
  const cfg = normalizeConfig(minimal({ tv: { host: '127.0.0.1', restPort: 18001, wsPort: 18002 }, extra: { a: 1 } }));
  assert.equal(cfg.tv.restPort, 18001);
  assert.equal(cfg.tv.wsPort, 18002);
  assert.deepEqual(cfg.extra, { a: 1 });
  assert.ok(problemsOf(minimal({ tv: { host: 'http://1.2.3.4' } })).some((p) => p.startsWith('tv.host:')));
});

test('generateToken returns 32 url-safe chars', () => {
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const t = generateToken();
    assert.equal(t.length, 32);
    assert.match(t, /^[A-Za-z0-9_-]{32}$/);
    seen.add(t);
  }
  assert.equal(seen.size, 50);
  // a generated token passes validation
  normalizeConfig(minimal({ server: { token: generateToken() } }));
});

test('publicConfig has no secrets', () => {
  const cfg = normalizeConfig(
    minimal({
      hikvision: { host: '127.0.0.1', username: 'admin', password: 'HikPass#1' },
      door: { type: 'hikvision' },
      gate: { type: 'homebridge-ui', homebridgeUi: { url: 'http://127.0.0.1:8581', username: 'admin', password: 'HbPass#2' } },
      ring: { sources: [{ type: 'webhook' }, { type: 'mqtt', url: 'mqtt://127.0.0.1', password: 'MqPass#3' }] },
    }),
  );
  const pub = publicConfig(cfg);
  const text = JSON.stringify(pub);
  for (const secret of [TOKEN, 'HikPass#1', 'HbPass#2', 'MqPass#3', 'Sekret123', 'rtsp://']) {
    assert.ok(!text.includes(secret), `publicConfig leaks ${secret}`);
  }
  assert.equal(pub.title, 'Domofon');
  assert.equal(pub.ui.stream, 'hls');
  assert.deepEqual(
    pub.cameras.map((c) => [c.id, c.name, c.slot, c.enabled]),
    [
      ['furtka', 'Furtka', 0, true],
      ['brama', 'Brama wjazdowa', 1, true],
      ['drzwi', 'Drzwi wejściowe', 2, false],
    ],
  );
  assert.equal(pub.door.label, 'Otwórz furtkę');
  assert.equal(pub.gate.confirm, true);
  // hub 1.3.0: a control type set and no door.enabled / gate.enabled = shown on the TVs
  assert.deepEqual([pub.door.enabled, pub.door.available, pub.gate.enabled, pub.gate.available], [true, true, true, true]);
  assert.equal(pub.ring.webhook, true);
});

test('stripJsonComments keeps strings intact', () => {
  const text = '{\n // comment\n "url": "http://a/b//c", /* block */ "x": "/* not */"\n}';
  assert.deepEqual(JSON.parse(stripJsonComments(text)), { url: 'http://a/b//c', x: '/* not */' });
});

test('loadConfig: file mode warning, secrets registered, tokenFile next to config', (t) => {
  clearSecrets();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  const raw = minimal({ hikvision: { host: '127.0.0.1', username: 'admin', password: 'HikPass#1' }, door: { type: 'hikvision' } });
  fs.writeFileSync(file, '// jsonc header\n' + JSON.stringify(raw, null, 2), { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  const loaded = loadConfig(file);
  assert.equal(loaded.path, file);
  assert.equal(loaded.dir, dir);
  assert.ok(loaded.warnings.some((w) => w.includes('chmod 600')), loaded.warnings.join('\n'));
  assert.equal(loaded.cfg.tv.tokenFile, path.join(dir, 'state', 'tv-token.txt'));
  // secrets now redacted everywhere
  const line = redact(`token=${TOKEN} pass HikPass#1 url rtsp://admin:Sekret123@127.0.0.1:554/s1`);
  assert.ok(!line.includes(TOKEN));
  assert.ok(!line.includes('HikPass#1'));
  assert.ok(!line.includes('Sekret123'));
  assert.ok(line.includes('rtsp://admin:***@127.0.0.1:554/s1'));

  fs.chmodSync(file, 0o600);
  assert.ok(!loadConfig(file).warnings.some((w) => w.includes('chmod 600')));
  clearSecrets();
});

test('loadConfig: missing file and invalid JSON give Polish ConfigError without content', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(
    () => loadConfig(path.join(dir, 'nope.json')),
    (err) => err instanceof ConfigError && err.problems[0].includes('nie znaleziono pliku konfiguracji'),
  );
  const file = path.join(dir, 'bad.json');
  fs.writeFileSync(file, '{"server": {"token": "SuperSecretValue123456789"} "x": 1}', { mode: 0o600 });
  assert.throws(
    () => loadConfig(file),
    (err) => err instanceof ConfigError && err.problems[0].includes('nie jest poprawnym JSON') && !err.message.includes('SuperSecret'),
  );
});

test('resolveConfigPath: argument, then $DOMOFON_CONFIG, then ./config/config.json', () => {
  const saved = process.env.DOMOFON_CONFIG;
  try {
    process.env.DOMOFON_CONFIG = '/etc/x/config.json';
    assert.equal(resolveConfigPath('/a/b.json'), '/a/b.json');
    assert.equal(resolveConfigPath(), '/etc/x/config.json');
    delete process.env.DOMOFON_CONFIG;
    assert.equal(resolveConfigPath(), path.resolve('config/config.json'));
  } finally {
    if (saved === undefined) delete process.env.DOMOFON_CONFIG;
    else process.env.DOMOFON_CONFIG = saved;
  }
});
