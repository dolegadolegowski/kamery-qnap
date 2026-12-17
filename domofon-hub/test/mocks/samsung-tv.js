// Mock Samsung Tizen TV: REST API (the real one is on :8001) and the remote-control WebSocket
// (the real one is wss on :8002). Both bind 127.0.0.1:0 only, on two separate ports.
//
//   const tv = await startMockTv({
//     appId: 'DomofonApp.Domofon',
//     powerState: 'on',          // 'on' | 'standby' | null (null -> device without PowerState)
//     installed: true,           // false -> app endpoints answer 404
//     ignoreRestLaunches: 0,     // number of first REST POSTs that do NOT make the app visible;
//                                // Infinity -> REST never works (forces the WS fallback)
//     visibleDelayMs: 0,         // delay between a launch and visible=true
//     ws: {
//       mode: 'allow',           // 'allow' | 'unauthorized' | 'timeout' (sends ms.channel.timeOut) | 'silent'
//       token: 'mock-tv-token-1',// token issued in ms.channel.connect (null -> none)
//       requireToken: false,     // true: a connection without the issued token gets unauthorized
//       launchVisible: true,     // ed.apps.launch makes the app visible
//     },
//     tls: null,                 // { key, cert } -> the WS server speaks wss://
//   });
//   tv.host ('127.0.0.1'), tv.restPort, tv.wsPort, tv.url ('http://127.0.0.1:<restPort>'), tv.wsUrl
//   tv.restLaunches  [{ appId, body, at }]          every REST POST /api/v2/applications/<id>
//   tv.restRequests  [{ method, url, at }]          every REST request
//   tv.wsConnections [{ url, name, token, at }]     name is base64-decoded
//   tv.wsMessages    [parsed JSON]                  every client message
//   tv.wsLaunches    [{ appId, action_type, at }]   ed.apps.launch requests
//   tv.setPowerState(s), tv.setVisible(bool), tv.setInstalled(bool), tv.setRestDown(bool)
//   tv.queueInfoDelay(...ms)   the next GET /api/v2/ answers come that late (one value per request)
//   tv.visible (getter)
//   await tv.close()

import http from 'node:http';
import { listen, closeServer, trackSockets, readBody, sendJson } from './util.js';
import { startMockWsServer } from './ws-server.js';

export async function startMockTv(options = {}) {
  const wsOpts = { mode: 'allow', token: 'mock-tv-token-1', requireToken: false, launchVisible: true, ...(options.ws || {}) };
  const state = {
    appId: options.appId || 'DomofonApp.Domofon',
    powerState: options.powerState === undefined ? 'on' : options.powerState,
    installed: options.installed === undefined ? true : !!options.installed,
    ignoreRestLaunches: options.ignoreRestLaunches || 0,
    visibleDelayMs: options.visibleDelayMs || 0,
    visible: false,
    running: false,
    restDown: false,
  };
  const restLaunches = [];
  const restRequests = [];
  const wsConnections = [];
  const wsMessages = [];
  const wsLaunches = [];
  const timers = new Set();
  const infoDelays = [];

  const makeVisible = () => {
    state.running = true;
    if (!state.visibleDelayMs) {
      state.visible = true;
      return;
    }
    const t = setTimeout(() => {
      timers.delete(t);
      state.visible = true;
    }, state.visibleDelayMs);
    timers.add(t);
  };

  const rest = http.createServer(async (req, res) => {
    restRequests.push({ method: req.method, url: req.url, at: Date.now() });
    if (state.restDown) {
      req.socket.destroy();
      return;
    }
    const body = await readBody(req).catch(() => Buffer.alloc(0));
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && (u.pathname === '/api/v2/' || u.pathname === '/api/v2')) {
      const delay = infoDelays.length ? infoDelays.shift() : 0;
      if (delay) {
        await new Promise((r) => setTimeout(r, delay));
        if (res.destroyed || req.socket.destroyed) return;
      }
      const device = {
        FrameTVSupport: 'false',
        GamePadSupport: 'true',
        ImeSyncedSupport: 'true',
        OS: 'Tizen',
        TokenAuthSupport: 'true',
        VoiceSupport: 'true',
        countryCode: 'PL',
        description: 'Samsung DTV RCR',
        developerIP: '0.0.0.0',
        developerMode: '1',
        firmwareVersion: 'Unknown',
        id: 'uuid:00000000-0000-0000-0000-000000000000',
        modelName: 'UE50AU7100',
        name: '[TV] Samsung Mock (50)',
        networkType: 'wireless',
        resolution: '3840x2160',
        type: 'Samsung SmartTV',
        wifiMac: '00:00:00:00:00:00',
      };
      if (state.powerState !== null) device.PowerState = state.powerState;
      return sendJson(res, 200, {
        device,
        id: device.id,
        isSupport: '{"DMP_DRM_PLAYREADY":"false","remote_available":"true","remote_fourDirections":"true"}',
        name: device.name,
        remote: '1.0',
        type: 'Samsung SmartTV',
        uri: `http://127.0.0.1:${restPort}/api/v2/`,
        version: '2.0.25',
      });
    }
    const m = /^\/api\/v2\/applications\/([^/]+)\/?$/.exec(u.pathname);
    if (m) {
      const appId = decodeURIComponent(m[1]);
      if (appId !== state.appId || !state.installed) {
        return sendJson(res, 404, { code: 404, message: 'Not found error.', status: 404 });
      }
      if (req.method === 'GET') {
        return sendJson(res, 200, { id: appId, name: 'Domofon', running: state.running, version: '1.0.0', visible: state.visible });
      }
      if (req.method === 'POST') {
        restLaunches.push({ appId, body: body.toString('utf8'), at: Date.now() });
        if (state.ignoreRestLaunches > 0) state.ignoreRestLaunches--;
        else makeVisible();
        return sendJson(res, 200, true);
      }
      if (req.method === 'DELETE') {
        state.visible = false;
        state.running = false;
        return sendJson(res, 200, true);
      }
    }
    return sendJson(res, 404, { code: 404, message: 'Not found error.', status: 404 });
  });
  const restSockets = trackSockets(rest);
  const restPort = await listen(rest);

  const ws = await startMockWsServer({
    tls: options.tls || undefined,
    path: '/api/v2/channels/samsung.remote.control',
    onConnection(conn) {
      const nameB64 = conn.query.get('name');
      const token = conn.query.get('token');
      let name = null;
      try {
        name = nameB64 ? Buffer.from(nameB64, 'base64').toString('utf8') : null;
      } catch {
        name = null;
      }
      wsConnections.push({ url: conn.url, name, token, at: Date.now() });
      let mode = wsOpts.mode;
      if (wsOpts.requireToken && token !== wsOpts.token) mode = 'unauthorized';
      if (mode === 'unauthorized') {
        conn.send(JSON.stringify({ event: 'ms.channel.unauthorized' }));
        return;
      }
      if (mode === 'timeout') {
        conn.send(JSON.stringify({ event: 'ms.channel.timeOut' }));
        return;
      }
      if (mode === 'silent') return;
      const data = {
        clients: [{ attributes: { name: nameB64 }, connectTime: Date.now(), deviceName: nameB64, id: 'client-1', isHost: false }],
        id: 'client-1',
      };
      if (wsOpts.token) data.token = wsOpts.token;
      conn.send(JSON.stringify({ data, event: 'ms.channel.connect' }));
      conn.on('message', (text) => {
        let msg;
        try {
          msg = JSON.parse(text);
        } catch {
          return;
        }
        wsMessages.push(msg);
        if (msg.method === 'ms.channel.emit' && msg.params && msg.params.event === 'ed.apps.launch') {
          const d = msg.params.data || {};
          wsLaunches.push({ appId: d.appId, action_type: d.action_type, at: Date.now() });
          if (d.appId === state.appId && state.installed && wsOpts.launchVisible) makeVisible();
          conn.send(JSON.stringify({ data: 200, event: 'ed.apps.launch', from: 'host' }));
        }
      });
    },
  });

  return {
    host: '127.0.0.1',
    restPort,
    wsPort: ws.port,
    url: `http://127.0.0.1:${restPort}`,
    wsUrl: ws.url,
    restLaunches,
    restRequests,
    wsConnections,
    wsMessages,
    wsLaunches,
    get visible() {
      return state.visible;
    },
    setPowerState(s) {
      state.powerState = s;
    },
    setVisible(v) {
      state.visible = !!v;
    },
    setInstalled(v) {
      state.installed = !!v;
    },
    setRestDown(v) {
      state.restDown = !!v;
    },
    queueInfoDelay(...ms) {
      infoDelays.push(...ms);
    },
    async close() {
      for (const t of timers) clearTimeout(t);
      await ws.close();
      await closeServer(rest, restSockets);
    },
  };
}
