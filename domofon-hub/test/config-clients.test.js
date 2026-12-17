// Config sections added in DESIGN.md §12: clients, displays, discovery, host.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeConfig, loadConfig, ConfigError, publicConfig } from '../src/config.js';
import { redact, clearSecrets } from '../src/log.js';

const TOKEN = 'cfg12-admin-token-abcdefghijklmnopqr';
const T1 = 'cfg12-client-token-1-abcdefghijklmn';
const T2 = 'cfg12-client-token-2-abcdefghijklmn';

function raw(over = {}) {
  return {
    server: { token: TOKEN },
    cameras: [{ url: '' }, { url: '' }, { url: '' }],
    door: { type: 'none' },
    gate: { type: 'none' },
    ring: { sources: [{ type: 'webhook' }] },
    ...over,
  };
}

function problems(r) {
  try {
    normalizeConfig(r, { dir: '/tmp/cfgdir' });
  } catch (err) {
    assert.ok(err instanceof ConfigError);
    return err.problems;
  }
  assert.fail('expected ConfigError');
}

test('defaults: no clients, no displays without tv.host, mdns on, preventIdleSleep off', () => {
  const cfg = normalizeConfig(raw(), { dir: '/tmp/cfgdir' });
  assert.deepEqual(cfg.clients, []);
  assert.deepEqual(cfg.displays, []);
  assert.deepEqual(cfg.discovery, { mdns: true, command: null });
  assert.deepEqual(cfg.host, { preventIdleSleep: false });
});

test('clients: normalised, default kind other and scopes [view]', () => {
  const cfg = normalizeConfig(
    raw({
      clients: [
        { id: 'samsung-tv', name: 'Samsung TV', kind: 'tizen', token: T1, scopes: ['control', 'view'] },
        { id: 'phone', token: T2 },
      ],
    }),
  );
  assert.deepEqual(
    cfg.clients.map((c) => [c.id, c.name, c.kind, c.scopes]),
    [
      ['samsung-tv', 'Samsung TV', 'tizen', ['view', 'control']],
      ['phone', 'phone', 'other', ['view']],
    ],
  );
});

test('clients: validation problems never quote tokens', () => {
  const p = problems(
    raw({
      clients: [
        { id: 'Bad Id', token: T1 },
        { id: 'admin', token: T2 },
        { id: 'a', token: 'short-secret-x' },
        { id: 'b', token: 'has spaces in the token!!!!!!' },
        { id: 'c', token: TOKEN },
        { id: 'd', token: T1, kind: 'fridge' },
        { id: 'd', token: 'cfg12-client-token-3-abcdefghijklmn', scopes: ['root'] },
        { id: 'e', token: 'cfg12-client-token-4-abcdefghijklmn', scopes: [] },
        'nope',
      ],
    }),
  );
  const text = p.join('\n');
  for (const want of [
    'clients[0].id',
    'clients[1].id: identyfikator „admin” jest zarezerwowany',
    'clients[2].token: token musi mieć co najmniej 24 znaki',
    'clients[3].token: dozwolone są tylko',
    'clients[4].token: token musi być inny',
    'clients[5].token: token musi być inny',
    'clients[5].kind',
    'clients[6].id: powtórzony identyfikator',
    'clients[6].scopes',
    'clients[7].scopes',
    'clients[8]: oczekiwano obiektu',
  ]) {
    assert.ok(text.includes(want), `missing problem: ${want}\n${text}`);
  }
  for (const s of [T1, T2, TOKEN, 'short-secret-x']) assert.ok(!text.includes(s), 'a token is quoted in a problem');
  assert.ok(problems(raw({ clients: {} })).some((x) => x.startsWith('clients:')));
});

test('displays: default from tv (samsung-tizen "samsung"), with every tv field', () => {
  const cfg = normalizeConfig(raw({ tv: { host: '127.0.0.1', wsFallback: true, restPort: 18001, launchOnRing: false } }), { dir: '/tmp/cfgdir' });
  assert.equal(cfg.displays.length, 1);
  const d = cfg.displays[0];
  assert.deepEqual(
    { type: d.type, id: d.id, name: d.name, host: d.host, appId: d.appId, wsFallback: d.wsFallback, restPort: d.restPort, launchOnRing: d.launchOnRing },
    { type: 'samsung-tizen', id: 'samsung', name: 'Samsung TV', host: '127.0.0.1', appId: 'DomofonApp.Domofon', wsFallback: true, restPort: 18001, launchOnRing: false },
  );
  assert.equal(d.tokenFile, path.join('/tmp/cfgdir', 'state', 'tv-token.txt'));
});

test('displays: explicit list wins; defaults per type; ids unique', () => {
  const cfg = normalizeConfig(
    raw({
      tv: { host: '127.0.0.1' },
      displays: [
        { type: 'android-adb', host: '127.0.0.1' },
        { type: 'android-adb', host: 'tv.local', port: 5556, wakeIfOff: true, launchOnRing: false },
        { type: 'webhook', url: 'http://127.0.0.1:1/hook?key=WebhookKey123', headers: { Authorization: 'Bearer HookBearer456' } },
        { type: 'samsung-tizen', id: 'sypialnia', host: '127.0.0.1' },
      ],
    }),
    { dir: '/tmp/cfgdir' },
  );
  assert.deepEqual(
    cfg.displays.map((d) => [d.type, d.id, d.name, d.launchOnRing]),
    [
      ['android-adb', 'android-tv', 'Android TV', true],
      ['android-adb', 'android-tv-2', 'Android TV', false],
      ['webhook', 'webhook', 'Webhook', true],
      ['samsung-tizen', 'sypialnia', 'Samsung TV', true],
    ],
  );
  const [a, b, w, s] = cfg.displays;
  assert.deepEqual(
    { port: a.port, adbPath: a.adbPath, component: a.component, wakeIfOff: a.wakeIfOff, timeoutMs: a.timeoutMs, adbHome: a.adbHome },
    { port: 5555, adbPath: 'adb', component: 'pl.domofon.tv/.MainActivity', wakeIfOff: false, timeoutMs: 8000, adbHome: path.join('/tmp/cfgdir', 'state', 'adb') },
  );
  assert.equal(b.port, 5556);
  assert.equal(b.wakeIfOff, true);
  assert.equal(w.method, 'POST');
  assert.equal(w.body, '');
  assert.equal(s.tokenFile, path.join('/tmp/cfgdir', 'state', 'tv-token-sypialnia.txt'), 'a second Samsung gets its own token file');
});

test('displays: validation', () => {
  const p = problems(
    raw({
      displays: [
        { type: 'android-adb' },
        { type: 'android-adb', host: 'http://x', component: 'pl.domofon.tv/.Main; reboot' },
        { type: 'webhook' },
        { type: 'samsung-tizen', host: '127.0.0.1', id: 'Zły' },
        { type: 'samsung-tizen', host: '127.0.0.1', id: 'x' },
        { type: 'samsung-tizen', host: '127.0.0.1', id: 'x' },
        { type: 'chromecast' },
        {},
      ],
    }),
  ).join('\n');
  for (const want of [
    'displays[0].host: wymagany',
    'displays[1].host: podaj sam adres',
    'displays[1].component',
    'displays[2].url',
    'displays[3].id',
    'displays[5].id: powtórzony',
    'displays[6].type: nieznana wartość',
    'displays[7].type: wymagany typ',
  ]) {
    assert.ok(p.includes(want), `missing: ${want}\n${p}`);
  }
  assert.ok(problems(raw({ displays: { a: 1 } })).some((x) => x.startsWith('displays:')));
});

test('discovery.command and host validation', () => {
  const cfg = normalizeConfig(raw({ discovery: { mdns: false, command: ['/bin/x', '{port}', 5] }, host: { preventIdleSleep: true, caffeinatePath: '/tmp/c' } }));
  assert.deepEqual(cfg.discovery, { mdns: false, command: ['/bin/x', '{port}', '5'] });
  assert.equal(cfg.host.preventIdleSleep, true);
  assert.equal(cfg.host.caffeinatePath, '/tmp/c', 'extras are kept');
  const p = problems(raw({ discovery: { mdns: 'yes', command: 'dns-sd -R' }, host: { preventIdleSleep: 1 } })).join('\n');
  assert.ok(p.includes('discovery.mdns'));
  assert.ok(p.includes('discovery.command'));
  assert.ok(p.includes('host.preventIdleSleep'));
});

test('publicConfig carries no client tokens or display secrets', () => {
  const cfg = normalizeConfig(
    raw({
      clients: [{ id: 'tv', token: T1, scopes: ['view'] }],
      displays: [{ type: 'webhook', url: 'http://127.0.0.1:1/hook?key=WebhookKey123' }],
    }),
  );
  const text = JSON.stringify(publicConfig(cfg));
  for (const s of [T1, TOKEN, 'WebhookKey123', '127.0.0.1:1']) assert.ok(!text.includes(s), s);
});

test('loadConfig: client tokens and webhook display secrets are registered; displays+tv warning', (t) => {
  clearSecrets();
  t.after(() => clearSecrets());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'domofon-cfg12-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify(
      raw({
        tv: { host: '127.0.0.1' },
        clients: [{ id: 'tv', token: T1, scopes: ['view'] }],
        displays: [{ type: 'webhook', url: 'http://127.0.0.1:1/hook?apikey=WebhookKey123', headers: { Authorization: 'Bearer HookBearer456' } }],
      }),
    ),
    { mode: 0o600 },
  );
  const { cfg, warnings } = loadConfig(file);
  assert.ok(warnings.some((w) => w.includes('„displays”') && w.includes('„tv”')), warnings.join('\n'));
  assert.ok(!warnings.some((w) => w.includes('tv.host nie jest ustawiony')));
  assert.equal(cfg.displays.length, 1);
  const line = redact(`a ${T1} b HookBearer456 c WebhookKey123`);
  for (const s of [T1, 'HookBearer456', 'WebhookKey123']) assert.ok(!line.includes(s), s);
});
