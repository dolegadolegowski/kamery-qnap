// Digest client: RFC 2617 / RFC 7616 vectors, parser and the request flow against the mock
// Hikvision server (which verifies Digest for real and rejects nonce reuse).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { digestRequest, parseChallenge, buildAuthorization, httpRequest, redactUrl } from '../src/integrations/digest.js';
import { startMockHikvision } from './mocks/hikvision.js';
import { listen, closeServer, trackSockets, freePort } from './mocks/util.js';

const T = { timeout: 10000 };

function authParams(header) {
  const out = {};
  const re = /([a-z0-9_-]+)=("([^"]*)"|[^,\s]*)/gi;
  let m;
  const body = header.replace(/^Digest\s+/i, '');
  while ((m = re.exec(body))) out[m[1].toLowerCase()] = { value: m[3] !== undefined ? m[3] : m[2], quoted: m[3] !== undefined };
  return out;
}

describe('parseChallenge', () => {
  test('parses the RFC 2617 example challenge', T, () => {
    const p = parseChallenge(
      'Digest realm="testrealm@host.com", qop="auth,auth-int", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41"',
    );
    assert.deepEqual(p, {
      realm: 'testrealm@host.com',
      qop: 'auth,auth-int',
      nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093',
      opaque: '5ccc069c403ebaf9f0171e9517f40e41',
    });
  });

  test('handles a Basic challenge in front, unquoted tokens and escapes', T, () => {
    const p = parseChallenge('Basic realm="x", Digest realm="a \\"b\\"", nonce=abc123, algorithm=MD5, stale=FALSE');
    assert.equal(p.realm, 'a "b"');
    assert.equal(p.nonce, 'abc123');
    assert.equal(p.algorithm, 'MD5');
    assert.equal(p.stale, 'FALSE');
  });

  test('accepts several header values and returns null without Digest', T, () => {
    assert.equal(parseChallenge('Basic realm="x"'), null);
    assert.equal(parseChallenge(undefined), null);
    assert.equal(parseChallenge(''), null);
    const p = parseChallenge(['Basic realm="x"', 'Digest realm="r", nonce="n", qop="auth"']);
    assert.equal(p.nonce, 'n');
  });

  test('prefers a supported algorithm when several Digest challenges are offered', T, () => {
    const p = parseChallenge(['Digest realm="r", nonce="n1", algorithm=SHA-512-256', 'Digest realm="r", nonce="n2", algorithm=MD5']);
    assert.equal(p.nonce, 'n2');
  });
});

describe('buildAuthorization (RFC vectors)', () => {
  test('RFC 2617 section 3.5 example', T, () => {
    const h = buildAuthorization({
      username: 'Mufasa',
      password: 'Circle Of Life',
      realm: 'testrealm@host.com',
      nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093',
      uri: '/dir/index.html',
      method: 'GET',
      qop: 'auth,auth-int',
      nc: '00000001',
      cnonce: '0a4f113b',
      opaque: '5ccc069c403ebaf9f0171e9517f40e41',
    });
    const p = authParams(h);
    assert.equal(p.response.value, '6629fae49393a05397450978507c4ef1');
    assert.equal(p.qop.value, 'auth');
    assert.equal(p.qop.quoted, false, 'qop must be unquoted');
    assert.equal(p.nc.value, '00000001');
    assert.equal(p.nc.quoted, false, 'nc must be unquoted');
    assert.equal(p.cnonce.quoted, true);
    assert.equal(p.opaque.value, '5ccc069c403ebaf9f0171e9517f40e41');
    assert.equal(p.uri.value, '/dir/index.html');
    assert.ok(!('algorithm' in p), 'algorithm is only echoed when the server sent it');
  });

  test('RFC 7616 section 3.9.1 example, MD5 and SHA-256', T, () => {
    const base = {
      username: 'Mufasa',
      password: 'Circle of Life',
      realm: 'http-auth@example.org',
      nonce: '7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v',
      uri: '/dir/index.html',
      method: 'GET',
      qop: 'auth',
      nc: '00000001',
      cnonce: 'f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ',
      opaque: 'FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS',
    };
    const md5 = authParams(buildAuthorization({ ...base, algorithm: 'MD5' }));
    assert.equal(md5.response.value, '8ca523f5e9506fed4657c9700eebdbec');
    assert.equal(md5.algorithm.value, 'MD5');
    assert.equal(md5.algorithm.quoted, false);
    const sha = authParams(buildAuthorization({ ...base, algorithm: 'SHA-256' }));
    assert.equal(sha.response.value, '753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1');
  });

  test('RFC 2069 form when no qop is offered, empty opaque omitted', T, () => {
    const h = buildAuthorization({
      username: 'Mufasa',
      password: 'CircleOfLife',
      realm: 'testrealm@host.com',
      nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093',
      uri: '/dir/index.html',
      method: 'GET',
      opaque: '',
    });
    const p = authParams(h);
    // RFC 2069 example: response = MD5(HA1:nonce:HA2)
    assert.equal(p.response.value, '1949323746fe6a43ef61f9606e7febea');
    assert.ok(!('qop' in p) && !('nc' in p) && !('cnonce' in p));
    assert.ok(!('opaque' in p), 'an empty opaque must not be sent');
  });

  test('generates a 16-hex-digit cnonce when none is given', T, () => {
    const p = authParams(buildAuthorization({ username: 'u', password: 'p', realm: 'r', nonce: 'n', uri: '/', qop: 'auth' }));
    assert.match(p.cnonce.value, /^[0-9a-f]{16}$/);
  });
});

describe('digestRequest against the mock Hikvision', () => {
  let hik;
  before(async () => {
    hik = await startMockHikvision({ username: 'admin', password: 'pw-test-1', opaque: '' });
  });
  after(async () => {
    await hik.close();
  });

  test('makes a fresh handshake for every call; uri includes the query; no empty opaque', T, async () => {
    const start = hik.requests.length;
    const url = `${hik.url}/ISAPI/VideoIntercom/callStatus?format=json`;
    for (let i = 0; i < 3; i++) {
      const r = await digestRequest({ method: 'GET', url, username: 'admin', password: 'pw-test-1', timeoutMs: 2000 });
      assert.equal(r.status, 200);
      assert.ok(Buffer.isBuffer(r.body));
      assert.equal(JSON.parse(r.body.toString()).CallStatus.status, 'idle');
    }
    const reqs = hik.requests.slice(start);
    assert.equal(reqs.length, 6, 'two requests (challenge + auth) per call');
    const nonces = new Set();
    for (let i = 0; i < 6; i += 2) {
      assert.equal(reqs[i].authorization, null, 'first leg is unauthenticated');
      assert.ok(reqs[i + 1].authorized, `second leg authorised (${reqs[i + 1].authError || ''})`);
      const p = authParams(reqs[i + 1].authorization);
      assert.equal(p.uri.value, '/ISAPI/VideoIntercom/callStatus?format=json');
      assert.ok(!('opaque' in p));
      assert.equal(p.algorithm.value, 'MD5', 'algorithm echoed because the challenge had it');
      nonces.add(p.nonce.value);
    }
    assert.equal(nonces.size, 3, 'a new nonce every call');
    assert.equal(hik.stats.nonceReuse, 0);
  });

  test('the mock rejects a replayed Authorization (nonce reuse)', T, async () => {
    const url = `${hik.url}/ISAPI/System/deviceInfo`;
    await digestRequest({ url, username: 'admin', password: 'pw-test-1' });
    const last = hik.requests[hik.requests.length - 1];
    assert.ok(last.authorized);
    const replay = await httpRequest({ url, headers: { Authorization: last.authorization } });
    assert.equal(replay.status, 401);
    assert.ok(hik.stats.nonceReuse >= 1);
  });

  test('sends the body on PUT in both legs', T, async () => {
    const body = '<RemoteControlDoor><cmd>open</cmd></RemoteControlDoor>';
    const r = await digestRequest({
      method: 'PUT',
      url: `${hik.url}/ISAPI/AccessControl/RemoteControl/door/1`,
      username: 'admin',
      password: 'pw-test-1',
      headers: { 'Content-Type': 'application/xml' },
      body,
    });
    assert.equal(r.status, 200);
    const reqs = hik.requests.slice(-2);
    assert.equal(reqs[0].body, body);
    assert.equal(reqs[1].body, body);
  });

  test('wrong password -> AUTH after exactly one authenticated attempt', T, async () => {
    const start = hik.requests.length;
    await assert.rejects(
      digestRequest({ url: `${hik.url}/ISAPI/System/deviceInfo`, username: 'admin', password: 'wrong' }),
      (err) => err.code === 'AUTH' && err.status === 401,
    );
    assert.equal(hik.requests.length - start, 2, 'never retried');
  });

  test('locked account (401 without challenge) -> NO_CHALLENGE, a single request', T, async () => {
    hik.lock();
    try {
      const start = hik.requests.length;
      await assert.rejects(
        digestRequest({ url: `${hik.url}/ISAPI/System/deviceInfo`, username: 'admin', password: 'pw-test-1' }),
        (err) => err.code === 'NO_CHALLENGE',
      );
      assert.equal(hik.requests.length - start, 1);
    } finally {
      hik.unlock();
    }
  });

  test('network failure -> NET', T, async () => {
    hik.setNetworkFailure(true);
    try {
      await assert.rejects(
        digestRequest({ url: `${hik.url}/ISAPI/System/deviceInfo`, username: 'admin', password: 'pw-test-1' }),
        (err) => err.code === 'NET',
      );
    } finally {
      hik.setNetworkFailure(false);
    }
    const port = await freePort();
    await assert.rejects(digestRequest({ url: `http://127.0.0.1:${port}/x`, username: 'a', password: 'b' }), (err) => err.code === 'NET');
  });

  test('timeout -> TIMEOUT', T, async () => {
    hik.setDelay(500);
    try {
      const t0 = Date.now();
      await assert.rejects(
        digestRequest({ url: `${hik.url}/ISAPI/System/deviceInfo`, username: 'admin', password: 'pw-test-1', timeoutMs: 100 }),
        (err) => err.code === 'TIMEOUT',
      );
      assert.ok(Date.now() - t0 < 450);
    } finally {
      hik.setDelay(0);
    }
  });
});

describe('digestRequest variants', () => {
  test('RFC 2069 server (no qop) and a non-empty opaque that must be echoed', T, async () => {
    const hik = await startMockHikvision({ username: 'u', password: 'p', qop: false, opaque: 'opaque-xyz', algorithm: null });
    try {
      const r = await digestRequest({ url: `${hik.url}/ISAPI/System/deviceInfo`, username: 'u', password: 'p' });
      assert.equal(r.status, 200);
      const p = authParams(hik.requests[hik.requests.length - 1].authorization);
      assert.equal(p.opaque.value, 'opaque-xyz');
      assert.ok(!('qop' in p));
      assert.ok(!('algorithm' in p));
    } finally {
      await hik.close();
    }
  });

  test('SHA-256 challenge', T, async () => {
    const hik = await startMockHikvision({ username: 'u', password: 'p', algorithm: 'SHA-256' });
    try {
      const r = await digestRequest({ url: `${hik.url}/ISAPI/System/deviceInfo?x=1`, username: 'u', password: 'p' });
      assert.equal(r.status, 200);
    } finally {
      await hik.close();
    }
  });

  test('a non-401 first response is returned as is (anonymous access)', T, async () => {
    const hik = await startMockHikvision({ anonymous: true });
    try {
      const r = await digestRequest({ url: `${hik.url}/ISAPI/VideoIntercom/callStatus?format=json`, username: 'x', password: 'y' });
      assert.equal(r.status, 200);
      assert.equal(hik.requests.length, 1);
      assert.equal(hik.requests[0].authorization, null);
    } finally {
      await hik.close();
    }
  });

  test('a 401 with only a Basic challenge -> NO_CHALLENGE', T, async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' });
      res.end();
    });
    const sockets = trackSockets(server);
    const port = await listen(server);
    try {
      await assert.rejects(digestRequest({ url: `http://127.0.0.1:${port}/`, username: 'a', password: 'b' }), (e) => e.code === 'NO_CHALLENGE');
    } finally {
      await closeServer(server, sockets);
    }
  });

  test('redactUrl hides credentials', T, () => {
    assert.equal(redactUrl('rtsp://admin:s3cret@cam/x?token=abc&x=1'), 'rtsp://admin:***@cam/x?token=***&x=1');
  });
});
