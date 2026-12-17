// Mock Hikvision door station (ISAPI) with real HTTP Digest auth. Binds 127.0.0.1:0 only.
//
//   const hik = await startMockHikvision({
//     username: 'admin', password: 'secret',
//     realm: 'DS-KV0000-TEST(B)',
//     qop: true,              // false -> RFC 2069 challenge (no qop)
//     opaque: '',             // '' -> challenge carries opaque="" (client must NOT echo it);
//                             // null -> no opaque; 'abc' -> must be echoed exactly
//     algorithm: 'MD5',       // null -> challenge has no algorithm param
//     lockAfterFailures: 0,   // >0: lock the account after N failed authentications
//     anonymous: false,       // true: every endpoint answers without auth
//     status: 'idle',         // initial callStatus / callerInfo status
//     script: { callStatus: ['idle', 'ring', 'ring', 'idle'] },  // consumed one per authorised status poll
//     delayMs: 0,             // delay before every response
//     maxDoor: 2,
//   });
//   hik.url, hik.port, hik.host ('127.0.0.1')
//   hik.requests  [{ method, url, path, body, headers, authorization, authorized, status, startedAt, endedAt }]
//   hik.doorOpens [{ doorNo, body, contentType }]
//   hik.stats     { challenges, authOk, authFailed, nonceReuse, maxConcurrent }
//   hik.setStatus(s)                    current call status ('idle'|'ring'|'onCall')
//   hik.setDoorResponse({ httpStatus=200, statusCode, statusString, subStatusCode } | null)
//   hik.lock() / hik.unlock()           locked -> 401 WITHOUT WWW-Authenticate (Hikvision illegal-login lock)
//   hik.setNetworkFailure(bool)         true -> every new connection is reset immediately
//   hik.setDelay(ms)
//   hik.setPassword(pw)
//   hik.authorizedRequests()            requests that passed Digest auth
//   await hik.close()
//
// Digest checks: nonce must be one this mock issued and never used before (reuse is rejected
// with a fresh challenge), uri must equal the request path including the query, qop and nc must be
// unquoted, cnonce present, opaque must be echoed only when non-empty, response must be correct.

import http from 'node:http';
import crypto from 'node:crypto';
import { listen, closeServer, trackSockets, readBody, sleep } from './util.js';

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';
const NS = 'version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema"';

export function responseStatusXml(requestURL, statusCode, statusString, subStatusCode) {
  return (
    XML_HEAD +
    `<ResponseStatus ${NS}>\n<requestURL>${requestURL}</requestURL>\n<statusCode>${statusCode}</statusCode>\n` +
    `<statusString>${statusString}</statusString>\n<subStatusCode>${subStatusCode}</subStatusCode>\n</ResponseStatus>\n`
  );
}

/** Independent parser of a client's Authorization header (kept separate from src/). */
function parseAuthorization(h) {
  const m = /^Digest\s+(.*)$/is.exec(String(h || ''));
  if (!m) return null;
  const out = {};
  const quoted = {};
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]*))/g;
  let a;
  while ((a = re.exec(m[1]))) {
    const k = a[1].toLowerCase();
    if (a[2] !== undefined) {
      out[k] = a[2].replace(/\\(.)/g, '$1');
      quoted[k] = true;
    } else {
      out[k] = a[3];
      quoted[k] = false;
    }
  }
  return { params: out, quoted };
}

export async function startMockHikvision(options = {}) {
  const cfg = {
    username: 'admin',
    password: 'secret',
    realm: 'DS-KV0000-TEST(B)',
    qop: true,
    opaque: '',
    algorithm: 'MD5',
    lockAfterFailures: 0,
    anonymous: false,
    status: 'idle',
    delayMs: 0,
    maxDoor: 2,
    ...options,
  };
  const state = {
    status: cfg.status,
    queue: options.script && Array.isArray(options.script.callStatus) ? options.script.callStatus.slice() : [],
    locked: false,
    netFail: false,
    delayMs: cfg.delayMs,
    doorResponse: null,
    inflight: 0,
    failures: 0,
    deviceInfo: {
      deviceName: 'Furtka',
      deviceID: '00000000-0000-0000-0000-000000000000',
      model: 'DS-KV0000-TEST(B)',
      serialNumber: 'DS-KV0000-TEST(B)0100000000WRMOCK0001',
      macAddress: '00:00:00:00:00:00',
      firmwareVersion: 'V0.0.0',
      firmwareReleasedDate: 'build 200101',
      deviceType: 'VIS',
    },
  };
  const nonces = new Map(); // nonce -> { used, opaque }
  const requests = [];
  const doorOpens = [];
  const stats = { challenges: 0, authOk: 0, authFailed: 0, nonceReuse: 0, maxConcurrent: 0 };

  function challengeHeader() {
    const nonce = crypto.randomBytes(16).toString('hex');
    nonces.set(nonce, { used: false });
    stats.challenges++;
    const parts = [];
    if (cfg.qop) parts.push('qop="auth"');
    parts.push(`realm="${cfg.realm}"`, `nonce="${nonce}"`);
    if (cfg.opaque !== null && cfg.opaque !== undefined) parts.push(`opaque="${cfg.opaque}"`);
    if (cfg.algorithm) parts.push(`algorithm="${cfg.algorithm}"`);
    parts.push('stale="FALSE"');
    return 'Digest ' + parts.join(', ');
  }

  function verify(req) {
    const parsed = parseAuthorization(req.headers.authorization);
    if (!parsed) return 'missing';
    const { params: p, quoted } = parsed;
    const entry = nonces.get(p.nonce);
    if (!entry) return 'unknown-nonce';
    if (entry.used) {
      stats.nonceReuse++;
      return 'nonce-reuse';
    }
    entry.used = true;
    if (p.username !== cfg.username) return 'user';
    if (p.realm !== cfg.realm) return 'realm';
    if (p.uri !== req.url) return 'uri';
    if (cfg.opaque) {
      if (p.opaque !== cfg.opaque) return 'opaque';
    } else if ('opaque' in p) {
      return 'unexpected-opaque';
    }
    if (cfg.algorithm && p.algorithm && p.algorithm.toUpperCase() !== cfg.algorithm.toUpperCase()) return 'algorithm';
    const H = String(cfg.algorithm || 'MD5').toUpperCase().startsWith('SHA-256') ? sha256 : md5;
    const ha1 = H(`${cfg.username}:${cfg.realm}:${cfg.password}`);
    const ha2 = H(`${req.method}:${p.uri}`);
    let expected;
    if (cfg.qop) {
      if (p.qop !== 'auth' || quoted.qop) return 'qop';
      if (!/^[0-9a-f]{8}$/i.test(p.nc || '') || quoted.nc) return 'nc';
      if (!p.cnonce || !quoted.cnonce) return 'cnonce';
      expected = H(`${ha1}:${p.nonce}:${p.nc}:${p.cnonce}:${p.qop}:${ha2}`);
    } else {
      if ('qop' in p || 'nc' in p) return 'qop-unexpected';
      expected = H(`${ha1}:${p.nonce}:${ha2}`);
    }
    if (p.response !== expected) return 'response';
    return null;
  }

  function lockedBody() {
    return (
      XML_HEAD +
      '<userCheck><statusValue>401</statusValue><statusString>Unauthorized</statusString>' +
      '<isDefaultPassword>false</isDefaultPassword><isRiskPassword>false</isRiskPassword>' +
      '<isActivated>true</isActivated><lockStatus>lock</lockStatus><unlockTime>1800</unlockTime>' +
      '<retryLoginTime>0</retryLoginTime></userCheck>\n'
    );
  }

  function send(res, status, body, type = 'application/xml', extra = {}) {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body), ...extra });
    res.end(body);
  }

  function nextStatus() {
    if (state.queue.length) state.status = state.queue.shift();
    return state.status;
  }

  function route(req, res, body, rec) {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    if (req.method === 'GET' && p === '/ISAPI/System/deviceInfo') {
      const d = state.deviceInfo;
      const xml =
        XML_HEAD +
        `<DeviceInfo ${NS}>\n` +
        Object.entries(d).map(([k, v]) => `<${k}>${v}</${k}>`).join('\n') +
        '\n</DeviceInfo>\n';
      return send(res, 200, xml);
    }
    if (req.method === 'GET' && p === '/ISAPI/AccessControl/RemoteControl/door/capabilities') {
      const xml =
        XML_HEAD +
        `<RemoteControlDoor ${NS}>\n<doorNo min="1" max="${cfg.maxDoor}"/>\n<cmd opt="open,alwaysOpen,resume"/>\n</RemoteControlDoor>\n`;
      return send(res, 200, xml);
    }
    const door = /^\/ISAPI\/AccessControl\/RemoteControl\/door\/(\d+)$/.exec(p);
    if (door && req.method === 'PUT') {
      const doorNo = Number(door[1]);
      const contentType = req.headers['content-type'] || null;
      const text = body.toString('utf8');
      doorOpens.push({ doorNo, body: text, contentType });
      rec.doorNo = doorNo;
      if (state.doorResponse) {
        const d = state.doorResponse;
        return send(res, d.httpStatus || 200, responseStatusXml(p, d.statusCode, d.statusString, d.subStatusCode));
      }
      if (text.trim().startsWith('{') || /json/i.test(contentType || '')) {
        return send(res, 400, responseStatusXml(p, 6, 'Invalid Content', 'badXmlFormat'));
      }
      if (!/<cmd>\s*open\s*<\/cmd>/.test(text)) {
        return send(res, 400, responseStatusXml(p, 6, 'Invalid Content', 'badParameters'));
      }
      if (doorNo < 1 || doorNo > cfg.maxDoor) {
        return send(res, 200, responseStatusXml(p, 4, 'Invalid Operation', 'invalidOperation'));
      }
      return send(res, 200, responseStatusXml(p, 1, 'OK', 'ok'));
    }
    if (req.method === 'GET' && p === '/ISAPI/VideoIntercom/callStatus') {
      if (u.searchParams.get('format') !== 'json') return send(res, 400, responseStatusXml(p, 6, 'Invalid Content', 'badParameters'));
      const status = nextStatus();
      return send(res, 200, JSON.stringify({ CallStatus: { status } }), 'application/json');
    }
    if (req.method === 'GET' && p === '/ISAPI/VideoIntercom/callerInfo') {
      if (u.searchParams.get('format') !== 'json') return send(res, 400, responseStatusXml(p, 6, 'Invalid Content', 'badParameters'));
      const status = nextStatus();
      return send(
        res,
        200,
        JSON.stringify({ CallerInfo: { buildingNo: 1, floorNo: 1, zoneNo: 1, unitNo: 1, devNo: 88, devType: 1, lockNum: 1, status } }),
        'application/json',
      );
    }
    return send(res, 404, responseStatusXml(p, 4, 'Invalid Operation', 'notSupport'));
  }

  const server = http.createServer(async (req, res) => {
    const rec = {
      method: req.method,
      url: req.url,
      path: req.url.split('?')[0],
      headers: { ...req.headers },
      authorization: req.headers.authorization || null,
      body: '',
      authorized: false,
      status: null,
      startedAt: Date.now(),
      endedAt: null,
    };
    requests.push(rec);
    state.inflight++;
    stats.maxConcurrent = Math.max(stats.maxConcurrent, state.inflight);
    res.on('finish', () => {
      rec.endedAt = Date.now();
      rec.status = res.statusCode;
    });
    res.on('close', () => {
      state.inflight--;
    });
    try {
      const body = await readBody(req);
      rec.body = body.toString('utf8');
      if (state.delayMs) await sleep(state.delayMs);
      if (state.locked) return send(res, 401, lockedBody());
      if (!cfg.anonymous) {
        if (!req.headers.authorization) {
          return send(res, 401, responseStatusXml(rec.path, 4, 'Invalid Operation', 'badAuthorization'), 'application/xml', {
            'WWW-Authenticate': challengeHeader(),
          });
        }
        const why = verify(req);
        if (why) {
          rec.authError = why;
          stats.authFailed++;
          state.failures++;
          if (cfg.lockAfterFailures > 0 && state.failures >= cfg.lockAfterFailures) state.locked = true;
          return send(res, 401, responseStatusXml(rec.path, 4, 'Invalid Operation', 'badAuthorization'), 'application/xml', {
            'WWW-Authenticate': challengeHeader(),
          });
        }
        stats.authOk++;
        state.failures = 0;
      }
      rec.authorized = true;
      return route(req, res, body, rec);
    } catch (err) {
      if (!res.headersSent) send(res, 500, String(err && err.message), 'text/plain');
    }
  });
  const sockets = trackSockets(server);
  server.on('connection', (sock) => {
    if (state.netFail) sock.destroy();
  });
  const port = await listen(server);

  return {
    host: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    doorOpens,
    stats,
    get status() {
      return state.status;
    },
    get locked() {
      return state.locked;
    },
    setStatus(s) {
      state.status = s;
      state.queue = [];
    },
    setDoorResponse(r) {
      state.doorResponse = r || null;
    },
    lock() {
      state.locked = true;
    },
    unlock() {
      state.locked = false;
      state.failures = 0;
    },
    setNetworkFailure(v) {
      state.netFail = !!v;
    },
    setDelay(ms) {
      state.delayMs = ms;
    },
    setPassword(pw) {
      cfg.password = pw;
    },
    authorizedRequests() {
      return requests.filter((r) => r.authorized);
    },
    close() {
      return closeServer(server, sockets);
    },
  };
}
