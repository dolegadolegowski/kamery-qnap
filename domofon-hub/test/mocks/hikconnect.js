// Mock Hik-Connect cloud API (the subset homebridge-hikconnect uses). Binds 127.0.0.1:0 only and
// never forwards anything: the hub's client reaches it through the `insecureLoopback` test option
// (https://127.0.0.1:<port> is sent as plain http).
//
//   const hc = await startMockHikConnect({
//     account: 'user@example.com', password: 'Plain-Pass',   // the mock checks md5(password)
//     sessionTtlSec: 3600,          // exp of the JWT-like sessionIds it issues
//     now: Date.now,                // clock for that exp (a test's virtual clock)
//     redirectTo: null,             // 'host:port' -> every login answers meta 1100 + loginArea.apiDomain
//     devices: [ { deviceSerial, name, deviceType, lockNum } ],
//         // lockNum: JSON string ('{"1":1}'), an object, 'garbage', or undefined (no optionals);
//         // { …, noStatus: true } -> the device has no statusInfos entry
//     unlockEmptyBody: false,       // true -> a successful unlock answers 200 with an empty body
//   });
//   hc.url ('http://127.0.0.1:<port>'), hc.httpsUrl ('https://127.0.0.1:<port>'), hc.host ('127.0.0.1:<port>')
//   hc.requests   every request: { kind, method, path, query, headers (lowercase keys), body, form, at }
//   hc.byKind(kind)  'login' | 'refresh' | 'list' | 'unlock' | 'status' | 'other'
//
// Call status (ring source hikconnect-callstatus):
//   GET /v3/devconfig/v1/call/<serial>/status?sessionId=…&clientType=55&lang=en-US&featureCode=<32 hex>
//   auth ONLY in the query: a request carrying a sessionId/clientType/lang/featureCode HEADER is
//   refused with HTTP 403 (like the real endpoint); a bad clientType/lang/featureCode -> HTTP 400; an
//   unknown sessionId -> HTTP 401 {meta 401}; a serial not on the account -> meta 20002.
//   Answer: { meta:{code:200}, data: '<JSON string>' } (data an object with { statusDataAsObject: true }),
//   data = { apiId, callStatus, verFlag, callerInfo:{buildingNo,…,devNo:1,devType:10}, rc }.
//   hc.setCallStatus(n)        callStatus of every later answer (default 1 = idle)
//   hc.queueStatus(...items)   next answers: a number (callStatus), { meta: code } or { status, body, headers }
//   hc.stats.statusMaxConcurrent  most status requests in flight at once
//   hc.queueLogin(...items)    next logins: a meta code (number) or { status, body } (raw answer)
//   hc.queueRefresh(...items)  next refreshes: a meta code or { status, body }
//   hc.queueUnlock(...items)   next unlocks: { status, body } (body: object, string or '' )
//   hc.queueList(...items)     next device-list pages: { status, body }
//   hc.setDelay(kind, ms)      delay before answering that kind
//   hc.setDevices(list), hc.setPassword(pw), hc.revokeSessions(), hc.issued (Set of sessionIds)
//   await hc.close()

import http from 'node:http';
import crypto from 'node:crypto';
import { listen, closeServer, trackSockets, readBody, sleep } from './util.js';

export const md5 = (s) => crypto.createHash('md5').update(String(s), 'utf8').digest('hex');

/** A JWT-shaped token (unsigned) with the given exp (epoch seconds). */
export function fakeJwt(expSec, extra = {}) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ exp: expSec, aud: 'mock', ...extra })}.${crypto.randomBytes(12).toString('base64url')}`;
}

export async function startMockHikConnect(options = {}) {
  const cfg = {
    account: 'user@example.com',
    password: 'Plain-Pass',
    sessionTtlSec: 3600,
    redirectTo: null,
    devices: [],
    unlockEmptyBody: false,
    statusDataAsObject: false,
    now: Date.now,
    ...options,
  };
  const requests = [];
  const queues = { login: [], refresh: [], unlock: [], list: [], status: [] };
  const delays = { login: 0, refresh: 0, unlock: 0, list: 0, status: 0, other: 0 };
  const stats = { statusInFlight: 0, statusMaxConcurrent: 0 };
  let callStatus = 1;
  const issued = new Set();
  const refreshTokens = new Set();
  let password = cfg.password;
  let devices = cfg.devices.slice();

  const issue = () => {
    const sessionId = fakeJwt(Math.floor(cfg.now() / 1000) + cfg.sessionTtlSec, { n: issued.size });
    const rf = `rf-${crypto.randomBytes(16).toString('hex')}`;
    issued.add(sessionId);
    refreshTokens.add(rf);
    return { sessionId, rf };
  };

  const send = (res, status, body) => {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  };
  const sendRaw = (res, item) => {
    if (item.headers) for (const [k, v] of Object.entries(item.headers)) res.setHeader(k, v);
    return send(res, item.status ?? 200, item.body === undefined ? '' : item.body);
  };
  const statusBody = (n) => {
    const data = { apiId: 51, callStatus: n, verFlag: 1, callerInfo: { buildingNo: 0, floorNo: 0, zoneNo: 0, unitNo: 0, devNo: 1, devType: 10 }, rc: 1 };
    return { meta: { code: 200, message: 'Operation completed.' }, data: cfg.statusDataAsObject ? data : JSON.stringify(data) };
  };

  const kindOf = (method, p) => {
    if (method === 'POST' && p === '/v3/users/login/v2') return 'login';
    if (method === 'PUT' && p === '/v3/apigateway/login') return 'refresh';
    if (method === 'GET' && p === '/v3/userdevices/v1/devices/pagelist') return 'list';
    if (method === 'PUT' && /^\/v3\/devconfig\/v1\/call\/[^/]+\/\d+\/remote\/unlock$/.test(p)) return 'unlock';
    if (method === 'GET' && /^\/v3\/devconfig\/v1\/call\/[^/]+\/status$/.test(p)) return 'status';
    return 'other';
  };

  const server = http.createServer(async (req, res) => {
    const body = (await readBody(req)).toString('utf8');
    const u = new URL(req.url, 'http://127.0.0.1');
    const kind = kindOf(req.method, u.pathname);
    const form = /x-www-form-urlencoded/.test(String(req.headers['content-type'] || '')) ? Object.fromEntries(new URLSearchParams(body)) : null;
    const rec = { kind, method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: { ...req.headers }, body, form, at: Date.now() };
    requests.push(rec);
    if (kind === 'status') {
      stats.statusInFlight++;
      stats.statusMaxConcurrent = Math.max(stats.statusMaxConcurrent, stats.statusInFlight);
      res.on('close', () => stats.statusInFlight--);
    }
    if (delays[kind]) await sleep(delays[kind]);
    if (res.destroyed) return;
    const sid = req.headers.sessionid;
    const sessionOk = typeof sid === 'string' && issued.has(sid);

    if (kind === 'login') {
      if (queues.login.length) {
        const item = queues.login.shift();
        if (typeof item === 'number') return send(res, 200, { meta: { code: item, message: `mock code ${item} for ${form ? form.account : '?'}` } });
        return sendRaw(res, item);
      }
      if (cfg.redirectTo) return send(res, 200, { meta: { code: 1100, message: 'redirect' }, loginArea: { apiDomain: cfg.redirectTo } });
      if (!form || form.account !== cfg.account) return send(res, 200, { meta: { code: 1013, message: 'user not exist' } });
      if (form.password !== md5(password)) return send(res, 200, { meta: { code: 1014, message: 'password error' } });
      const { sessionId, rf } = issue();
      return send(res, 200, { meta: { code: 200, message: 'Operation completed.' }, loginSession: { sessionId, rfSessionId: rf } });
    }
    if (kind === 'refresh') {
      if (queues.refresh.length) {
        const item = queues.refresh.shift();
        if (typeof item === 'number') return send(res, 200, { meta: { code: item, message: 'refresh refused' } });
        return sendRaw(res, item);
      }
      if (!form || !refreshTokens.has(form.refreshSessionId)) return send(res, 200, { meta: { code: 1001, message: 'refresh invalid' } });
      refreshTokens.delete(form.refreshSessionId);
      const { sessionId, rf } = issue();
      return send(res, 200, { meta: { code: 200 }, sessionInfo: { sessionId, refreshSessionId: rf } });
    }
    if (kind === 'list') {
      if (queues.list.length) return sendRaw(res, queues.list.shift());
      if (!sessionOk) return send(res, 401, { meta: { code: 401, message: 'session invalid' } });
      const limit = Number(rec.query.limit) || 100;
      const offset = Number(rec.query.offset) || 0;
      const page = devices.slice(offset, offset + limit);
      const statusInfos = {};
      for (const d of page) {
        if (d.noStatus) continue;
        statusInfos[d.deviceSerial] = d.lockNum === undefined ? { optionals: {} } : { optionals: { lockNum: d.lockNum } };
      }
      return send(res, 200, {
        meta: { code: 200 },
        deviceInfos: page.map((d) => ({ deviceSerial: d.deviceSerial, fullSerial: `${d.deviceType || 'DS'}${d.deviceSerial}`, name: d.name, deviceType: d.deviceType || 'DS-KV0000', version: 'V1.0' })),
        statusInfos,
        page: { offset, limit, totalResults: devices.length, hasNext: offset + limit < devices.length },
      });
    }
    if (kind === 'unlock') {
      if (queues.unlock.length) return sendRaw(res, queues.unlock.shift());
      if (!sessionOk) return send(res, 401, { meta: { code: 401, message: 'session invalid' } });
      return cfg.unlockEmptyBody ? send(res, 200, '') : send(res, 200, { meta: { code: 200, message: 'Operation completed.' } });
    }
    if (kind === 'status') {
      const q = rec.query;
      if (['sessionid', 'clienttype', 'lang', 'featurecode'].some((h) => h in req.headers)) return send(res, 403, { meta: { code: 403, message: 'header auth not accepted' } });
      if (q.clientType !== '55' || q.lang !== 'en-US' || !/^[0-9a-f]{32}$/.test(q.featureCode || '')) return send(res, 400, { meta: { code: 400, message: 'bad params' } });
      if (queues.status.length) {
        const item = queues.status.shift();
        if (typeof item === 'number') return send(res, 200, statusBody(item));
        if (item.meta !== undefined) return send(res, 200, { meta: { code: item.meta, message: `mock status code ${item.meta}` } });
        return sendRaw(res, item);
      }
      if (!issued.has(q.sessionId)) return send(res, 401, { meta: { code: 401, message: 'session invalid' } });
      const serial = decodeURIComponent(u.pathname.split('/')[5]);
      if (!devices.some((d) => d.deviceSerial === serial)) return send(res, 200, { meta: { code: 20002, message: 'device does not exist' } });
      return send(res, 200, statusBody(callStatus));
    }
    return send(res, 404, { meta: { code: 404, message: 'not found' } });
  });
  const sockets = trackSockets(server);
  const port = await listen(server);
  return {
    port,
    host: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}`,
    httpsUrl: `https://127.0.0.1:${port}`,
    requests,
    issued,
    stats,
    byKind: (kind) => requests.filter((r) => r.kind === kind),
    queueStatus: (...items) => queues.status.push(...items),
    setCallStatus: (n) => {
      callStatus = n;
    },
    queueLogin: (...items) => queues.login.push(...items),
    queueRefresh: (...items) => queues.refresh.push(...items),
    queueUnlock: (...items) => queues.unlock.push(...items),
    queueList: (...items) => queues.list.push(...items),
    setDelay: (kind, ms) => {
      delays[kind] = ms;
    },
    setDevices: (list) => {
      devices = list.slice();
    },
    setPassword: (pw) => {
      password = pw;
    },
    setRedirect: (to) => {
      cfg.redirectTo = to;
    },
    revokeSessions: () => issued.clear(),
    reset: () => {
      requests.length = 0;
    },
    close: () => closeServer(server, sockets),
  };
}
