// Mock homebridge-config-ui-x REST API (login + accessories). Binds 127.0.0.1:0 only.
//
//   const ui = await startMockHomebridgeUi({
//     username: 'admin', password: 'secret', otp: null,   // otp: required 2FA code or null
//     accessories: [makeGarageService({ uniqueId: 'g1', name: 'Brama' }), makeSwitchService(...)],
//     insecure: true,          // false -> GET /api/accessories returns [] (no insecure mode)
//     accessoriesError: false, // true -> GET /api/accessories returns HTTP 500
//     transitionMs: 0,         // >0: TargetDoorState goes through opening/closing first
//     tokenTtlSec: 28800,
//   });
//   ui.url, ui.port
//   ui.requests [{ method, url, auth, body, at }]    ui.logins [{ username, ok, status }]
//   ui.puts     [{ uniqueId, body }]             body = { characteristicType, value }
//   ui.expireTokens()           every issued token becomes invalid (next call gets 401)
//   ui.setPassword(pw)          change the password (to make re-login fail)
//   ui.setValue(uniqueId, characteristicType, value)
//   ui.setInsecure(bool), ui.setAccessoriesError(bool), ui.setAccessories(list)
//   ui.setLoginStatus(code|null)  every login answers this HTTP status (e.g. 429 throttle) instead
//   ui.setDelay(ms)               every request is answered (and a PUT applied) only after ms
//   ui.service(uniqueId)        the current service object
//   await ui.close()
//
//   makeGarageService({ uniqueId, name, current=1, target=1, accessoryName=name, aid=2, iid=10 })
//   makeSwitchService({ uniqueId, name, on=false, accessoryName=name, aid=3, iid=10 })
//   makeOtherService({ uniqueId, name, type='Lightbulb', humanType='Lightbulb' })
// Services follow the shape config-ui-x (hap-client) returns: uniqueId, aid, iid, uuid, type (name),
// humanType, serviceName, serviceCharacteristics[], accessoryInformation, values, instance.

import http from 'node:http';
import crypto from 'node:crypto';
import { listen, closeServer, trackSockets, readBody, sendJson, sleep } from './util.js';

const UUID = (short) => short.padStart(8, '0') + '-0000-1000-8000-0026BB765291';

function char(aid, iid, type, uuidShort, serviceType, serviceName, value, perms, format = 'uint8') {
  return {
    aid,
    iid,
    uuid: UUID(uuidShort),
    type,
    serviceType,
    serviceName,
    description: type.replace(/([a-z])([A-Z])/g, '$1 $2'),
    value,
    format,
    perms,
    canRead: perms.includes('pr'),
    canWrite: perms.includes('pw'),
    ev: perms.includes('ev'),
  };
}

function accessoryInfo(name) {
  return { Manufacturer: 'Mock', Model: 'Mock', Name: name, 'Serial Number': 'MOCK-0001', 'Firmware Revision': '1.0.0' };
}

function instance() {
  return { name: 'Mostek 0001', username: '0E:00:00:00:00:01', ipAddress: '127.0.0.1', port: 51826, services: [], connectionFailedCount: 0 };
}

export function makeGarageService({ uniqueId, name, current = 1, target = 1, accessoryName, aid = 2, iid = 10 } = {}) {
  return {
    uniqueId: uniqueId || crypto.randomBytes(32).toString('hex'),
    aid,
    iid,
    uuid: UUID('41'),
    type: 'GarageDoorOpener',
    humanType: 'Garage Door Opener',
    serviceName: name,
    serviceCharacteristics: [
      char(aid, iid + 1, 'CurrentDoorState', 'E', 'GarageDoorOpener', name, current, ['ev', 'pr']),
      char(aid, iid + 2, 'TargetDoorState', '32', 'GarageDoorOpener', name, target, ['ev', 'pr', 'pw']),
      char(aid, iid + 3, 'ObstructionDetected', '24', 'GarageDoorOpener', name, false, ['ev', 'pr'], 'bool'),
      char(aid, iid + 4, 'Name', '23', 'GarageDoorOpener', name, name, ['pr'], 'string'),
    ],
    accessoryInformation: accessoryInfo(accessoryName || name),
    values: { CurrentDoorState: current, TargetDoorState: target, ObstructionDetected: false, Name: name },
    instance: instance(),
  };
}

export function makeSwitchService({ uniqueId, name, on = false, accessoryName, aid = 3, iid = 10 } = {}) {
  return {
    uniqueId: uniqueId || crypto.randomBytes(32).toString('hex'),
    aid,
    iid,
    uuid: UUID('49'),
    type: 'Switch',
    humanType: 'Switch',
    serviceName: name,
    serviceCharacteristics: [
      char(aid, iid + 1, 'On', '25', 'Switch', name, on, ['ev', 'pr', 'pw'], 'bool'),
      char(aid, iid + 2, 'Name', '23', 'Switch', name, name, ['pr'], 'string'),
    ],
    accessoryInformation: accessoryInfo(accessoryName || name),
    values: { On: on, Name: name },
    instance: instance(),
  };
}

export function makeOtherService({ uniqueId, name, type = 'Lightbulb', humanType = 'Lightbulb', aid = 4, iid = 10 } = {}) {
  return {
    uniqueId: uniqueId || crypto.randomBytes(32).toString('hex'),
    aid,
    iid,
    uuid: UUID('43'),
    type,
    humanType,
    serviceName: name,
    serviceCharacteristics: [char(aid, iid + 1, 'Name', '23', type, name, name, ['pr'], 'string')],
    accessoryInformation: accessoryInfo(name),
    values: { Name: name },
    instance: instance(),
  };
}

export async function startMockHomebridgeUi(options = {}) {
  const cfg = {
    username: 'admin',
    password: 'secret',
    otp: null,
    insecure: true,
    accessoriesError: false,
    transitionMs: 0,
    tokenTtlSec: 28800,
    ...options,
  };
  let accessories = (options.accessories || []).map((s) => structuredClone(s));
  const tokens = new Set();
  const requests = [];
  const logins = [];
  const puts = [];
  const timers = new Set();

  const find = (id) => accessories.find((s) => s.uniqueId === id);

  function setValue(id, type, value) {
    const s = find(id);
    if (!s) return false;
    s.values[type] = value;
    const c = s.serviceCharacteristics.find((x) => x.type === type);
    if (c) c.value = value;
    return true;
  }

  const authed = (req) => {
    const h = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(h);
    return !!m && tokens.has(m[1]);
  };

  const server = http.createServer(async (req, res) => {
    const body = await readBody(req).catch(() => Buffer.alloc(0));
    const text = body.toString('utf8');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, url: req.url, auth: !!req.headers.authorization, body: json, at: Date.now() });
    if (cfg.delayMs > 0) await sleep(cfg.delayMs);

    if (req.method === 'POST' && u.pathname === '/api/auth/login') {
      if (cfg.loginStatus) {
        logins.push({ username: json && json.username, ok: false, status: cfg.loginStatus });
        return sendJson(res, cfg.loginStatus, { message: 'Too many failed login attempts', statusCode: cfg.loginStatus });
      }
      const ok =
        json &&
        json.username === cfg.username &&
        json.password === cfg.password &&
        (!cfg.otp || String(json.otp || '') === String(cfg.otp));
      logins.push({ username: json && json.username, ok: !!ok });
      if (!ok) {
        if (cfg.otp && json && json.username === cfg.username && json.password === cfg.password) {
          return sendJson(res, 412, { message: '2FA Code Required', error: 'Precondition Failed', statusCode: 412 });
        }
        return sendJson(res, 401, { message: 'Invalid username or password.', error: 'Unauthorized', statusCode: 401 });
      }
      const token = crypto.randomBytes(24).toString('hex');
      tokens.add(token);
      return sendJson(res, 201, { access_token: token, token_type: 'Bearer', expires_in: cfg.tokenTtlSec });
    }

    if (u.pathname.startsWith('/api/')) {
      if (!authed(req)) return sendJson(res, 401, { message: 'Unauthorized', statusCode: 401 });
    }

    if (req.method === 'GET' && u.pathname === '/api/accessories') {
      if (cfg.accessoriesError) return sendJson(res, 500, { message: 'Internal server error', statusCode: 500 });
      return sendJson(res, 200, cfg.insecure ? accessories : []);
    }
    const m = /^\/api\/accessories\/([^/]+)$/.exec(u.pathname);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const s = find(id);
      if (!s) return sendJson(res, 404, { message: 'Not Found', statusCode: 404 });
      if (req.method === 'GET') return sendJson(res, 200, s);
      if (req.method === 'PUT') {
        if (!json || typeof json.characteristicType !== 'string' || json.value === undefined) {
          return sendJson(res, 400, { message: 'characteristicType and value are required', statusCode: 400 });
        }
        const c = s.serviceCharacteristics.find((x) => x.type === json.characteristicType);
        if (!c || !c.canWrite) {
          return sendJson(res, 400, { message: `Invalid characteristicType: ${json.characteristicType}`, statusCode: 400 });
        }
        puts.push({ uniqueId: id, body: json });
        setValue(id, json.characteristicType, json.value);
        if (json.characteristicType === 'TargetDoorState') {
          const final = Number(json.value) === 0 ? 0 : 1;
          if (cfg.transitionMs > 0) {
            setValue(id, 'CurrentDoorState', final === 0 ? 2 : 3);
            const t = setTimeout(() => {
              timers.delete(t);
              setValue(id, 'CurrentDoorState', final);
            }, cfg.transitionMs);
            timers.add(t);
          } else {
            setValue(id, 'CurrentDoorState', final);
          }
        }
        return sendJson(res, 200, s);
      }
    }
    return sendJson(res, 404, { message: 'Not Found', statusCode: 404 });
  });
  const sockets = trackSockets(server);
  const port = await listen(server);

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    logins,
    puts,
    expireTokens() {
      tokens.clear();
    },
    setPassword(pw) {
      cfg.password = pw;
    },
    setValue,
    setInsecure(v) {
      cfg.insecure = !!v;
    },
    setAccessoriesError(v) {
      cfg.accessoriesError = !!v;
    },
    setAccessories(list) {
      accessories = list.map((s) => structuredClone(s));
    },
    setLoginStatus(code) {
      cfg.loginStatus = code || null;
    },
    setDelay(ms) {
      cfg.delayMs = Number(ms) || 0;
    },
    service(id) {
      return find(id);
    },
    async close() {
      for (const t of timers) clearTimeout(t);
      await closeServer(server, sockets);
    },
  };
}
