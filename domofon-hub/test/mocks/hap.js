// Mock HAP (HomeKit Accessory Protocol) bridge in Homebridge "insecure" mode. Binds 127.0.0.1:0 only.
//
//   const hap = await startMockHap({
//     pin: '031-45-154',
//     accessories: [makeHapBridge('Mostek 0001'), makeHapGarage({ aid: 2, name: 'Brama' }), makeHapSwitch({ aid: 3, name: 'Furtka' })],
//     insecure: true,      // false -> every request gets 470 (as HAP-NodeJS without insecure access)
//   });
//   hap.host ('127.0.0.1'), hap.port, hap.url
//   hap.requests [{ method, url, authorization, body }]
//   hap.writes   [{ aid, iid, value }]     every characteristic write received
//   hap.setValue(aid, iid, value), hap.getValue(aid, iid)
//   hap.setInsecure(bool)
//   hap.failWritesWith(status | null)      answer writes with 207 and this HAP status (e.g. -70402)
//   await hap.close()
//
//   makeHapBridge(name)                                  aid 1, AccessoryInformation only
//   makeHapGarage({ aid, name, current=1, target=1, fullUuids=false, serviceName=name })
//   makeHapSwitch({ aid, name, on=false })
// Types are short-form ("41", "E") like HAP-NodeJS emits, or full UUIDs with fullUuids:true.
// Garage layout: iid 1 AccessoryInformation (Name iid 4), iid 8 GarageDoorOpener:
// CurrentDoorState 9, TargetDoorState 10, ObstructionDetected 11, Name 12.

import http from 'node:http';
import { listen, closeServer, trackSockets, readBody } from './util.js';

const full = (short) => short.padStart(8, '0') + '-0000-1000-8000-0026BB765291';

function info(name, fullUuids) {
  const t = (s) => (fullUuids ? full(s) : s);
  return {
    type: t('3E'),
    iid: 1,
    characteristics: [
      { type: t('14'), iid: 2, perms: ['pw'], format: 'bool', description: 'Identify' },
      { type: t('20'), iid: 3, value: 'Mock', perms: ['pr'], format: 'string', description: 'Manufacturer' },
      { type: t('23'), iid: 4, value: name, perms: ['pr'], format: 'string', description: 'Name' },
      { type: t('30'), iid: 5, value: 'MOCK-0001', perms: ['pr'], format: 'string', description: 'Serial Number' },
    ],
  };
}

export function makeHapBridge(name = 'Mostek 0001') {
  return { aid: 1, services: [info(name, false)] };
}

export function makeHapGarage({ aid = 2, name = 'Brama', current = 1, target = 1, fullUuids = false, serviceName } = {}) {
  const t = (s) => (fullUuids ? full(s) : s);
  const chars = [
    { type: t('E'), iid: 9, value: current, perms: ['pr', 'ev'], format: 'uint8', description: 'Current Door State' },
    { type: t('32'), iid: 10, value: target, perms: ['pr', 'pw', 'ev'], format: 'uint8', description: 'Target Door State' },
    { type: t('24'), iid: 11, value: false, perms: ['pr', 'ev'], format: 'bool', description: 'Obstruction Detected' },
  ];
  if (serviceName !== null) {
    chars.push({ type: t('23'), iid: 12, value: serviceName || name, perms: ['pr'], format: 'string', description: 'Name' });
  }
  return { aid, services: [info(name, fullUuids), { type: t('41'), iid: 8, characteristics: chars }] };
}

export function makeHapSwitch({ aid = 3, name = 'Przełącznik', on = false } = {}) {
  return {
    aid,
    services: [
      info(name, false),
      {
        type: '49',
        iid: 8,
        characteristics: [
          { type: '25', iid: 9, value: on, perms: ['pr', 'pw', 'ev'], format: 'bool', description: 'On' },
          { type: '23', iid: 10, value: name, perms: ['pr'], format: 'string', description: 'Name' },
        ],
      },
    ],
  };
}

export async function startMockHap(options = {}) {
  const cfg = { pin: '031-45-154', insecure: true, ...options };
  const accessories = (options.accessories || [makeHapBridge(), makeHapGarage()]).map((a) => structuredClone(a));
  const requests = [];
  const writes = [];
  let failWrites = null;

  const findChar = (aid, iid) => {
    const acc = accessories.find((a) => a.aid === aid);
    if (!acc) return null;
    for (const s of acc.services) {
      const c = s.characteristics.find((x) => x.iid === iid);
      if (c) return { acc, svc: s, c };
    }
    return null;
  };

  const send = (res, status, obj) => {
    const body = obj === undefined ? '' : JSON.stringify(obj);
    const headers = { 'Content-Type': 'application/hap+json' };
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    res.writeHead(status, headers);
    res.end(body);
  };

  const server = http.createServer(async (req, res) => {
    const body = await readBody(req).catch(() => Buffer.alloc(0));
    let json = null;
    try {
      json = body.length ? JSON.parse(body.toString('utf8')) : null;
    } catch {
      json = null;
    }
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization || null, body: json });
    if (!cfg.insecure || req.headers.authorization !== cfg.pin) {
      return send(res, 470, { status: -70401 });
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/accessories') {
      return send(res, 200, { accessories });
    }
    if (req.method === 'GET' && u.pathname === '/characteristics') {
      const ids = String(u.searchParams.get('id') || '').split(',').filter(Boolean);
      const out = [];
      let bad = false;
      for (const id of ids) {
        const [aid, iid] = id.split('.').map(Number);
        const f = findChar(aid, iid);
        if (!f) {
          bad = true;
          out.push({ aid, iid, status: -70409 });
        } else {
          out.push({ aid, iid, value: f.c.value });
        }
      }
      return send(res, bad ? 207 : 200, { characteristics: out });
    }
    if (req.method === 'PUT' && u.pathname === '/characteristics') {
      const items = json && Array.isArray(json.characteristics) ? json.characteristics : null;
      if (!items) return send(res, 400, { status: -70410 });
      const results = [];
      let bad = false;
      for (const it of items) {
        writes.push({ aid: it.aid, iid: it.iid, value: it.value });
        const f = findChar(it.aid, it.iid);
        if (!f) {
          bad = true;
          results.push({ aid: it.aid, iid: it.iid, status: -70409 });
          continue;
        }
        if (!f.c.perms.includes('pw')) {
          bad = true;
          results.push({ aid: it.aid, iid: it.iid, status: -70404 });
          continue;
        }
        if (failWrites !== null) {
          bad = true;
          results.push({ aid: it.aid, iid: it.iid, status: failWrites });
          continue;
        }
        f.c.value = it.value;
        const tdsShort = String(f.c.type).toUpperCase().replace(/^0+/, '').split('-')[0];
        if (tdsShort === '32') {
          const cur = f.svc.characteristics.find((x) => String(x.type).toUpperCase().replace(/^0+/, '').split('-')[0] === 'E');
          if (cur) cur.value = Number(it.value) === 0 ? 0 : 1;
        }
        results.push({ aid: it.aid, iid: it.iid, status: 0 });
      }
      if (bad) return send(res, 207, { characteristics: results });
      res.writeHead(204);
      return res.end();
    }
    return send(res, 404, { status: -70409 });
  });
  const sockets = trackSockets(server);
  const port = await listen(server);

  return {
    host: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    writes,
    setValue(aid, iid, value) {
      const f = findChar(aid, iid);
      if (f) f.c.value = value;
      return !!f;
    },
    getValue(aid, iid) {
      const f = findChar(aid, iid);
      return f ? f.c.value : undefined;
    },
    setInsecure(v) {
      cfg.insecure = !!v;
    },
    failWritesWith(status) {
      failWrites = status === undefined ? null : status;
    },
    close() {
      return closeServer(server, sockets);
    },
  };
}
