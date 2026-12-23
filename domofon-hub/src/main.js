#!/usr/bin/env node
// Domofon hub entry point: loads the config and wires mosaic, integrations,
// displays, clients/pairing, controller, HTTP server, mDNS, (macOS) caffeinate and the
// Portal Usług helpers (§13.2: portal-attach, admin config/logs/restart).
//
//   node src/main.js [--config <path>]
//
// Also importable: startApp({ configPath }) returns { cfg, server, controller,
// pipeline, port, clients, pairing, displays, discovery, power, portalAttach, logRing,
// configAdmin, requestRestart, stop } (used by end-to-end tests).
//
// Restart (§13.2.6, POST /api/admin/restart and after an applied PUT /api/admin/config): about
// 300 ms after the answer the hub stops gracefully and exits with code 0; launchd KeepAlive or the
// Docker restart policy starts it again. runCli() routes it through the same shutdown as SIGTERM.
// Embedders and tests pass `onRestart` (called instead of stop+exit) or `exit` (called with 0
// after the graceful stop; default process.exit).

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, ConfigError, VERSION, configRevision, ringSourceWarning, deviceEnabled } from './config.js';
import { log as rootLog, redact, LogRing } from './log.js';
import { bus as globalBus } from './events.js';
import { MosaicPipeline } from './mosaic/pipeline.js';
import { killAllChildren } from './mosaic/camera.js';
import { Controller } from './core/controller.js';
import { ClientRegistry } from './core/clients.js';
import { PairingManager } from './core/pairing.js';
import { createHttpServer } from './http/server.js';
import { createDoor, createGate, createRingSources } from './integrations/index.js';
import { createDisplays } from './integrations/displays.js';
import { createNotifier } from './integrations/notify.js';
import { Discovery } from './discovery.js';
import { IdleSleepPreventer } from './host/power.js';
import { PortalAttach } from './host/portal-attach.js';
import { ProcessInfo } from './host/process-info.js';
import { PerformanceFile } from './host/performance-file.js';
import { ConfigAdmin } from './core/config-admin.js';

export const LOG_RING_LINES = 2000;
export const RESTART_DELAY_MS = 300;

export function parseArgs(argv) {
  const out = { config: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config' || a === '-c') out.config = argv[++i];
    else if (a.startsWith('--config=')) out.config = a.slice('--config='.length);
  }
  return out;
}

function safeCreate(what, fn, log) {
  try {
    return fn() ?? null;
  } catch (err) {
    log.error(`${what}: nie można utworzyć (${redact(err.message)}) – funkcja wyłączona`);
    return null;
  }
}

/**
 * Starts the whole hub. Resolves once the HTTP server listens.
 * @param {{configPath?: string, log?: object, bus?: object, listen?: boolean,
 *          onRestart?: (info: {source: string, reason: string}) => void, exit?: (code: number) => void,
 *          restartDelayMs?: number, portalAttachTiming?: object, integrationDeps?: object}} [opts]
 */
export async function startApp({
  configPath,
  log = rootLog,
  bus,
  listen = true,
  onRestart,
  exit = (code) => process.exit(code),
  restartDelayMs = RESTART_DELAY_MS,
  portalAttachTiming,
  integrationDeps,
  performanceFile = process.env.DOMOFON_PERFORMANCE_FILE || null,
} = {}) {
  // §13.2.5: every line of this logger tree also lands in the ring buffer behind GET /api/admin/logs
  const logRing = new LogRing(LOG_RING_LINES);
  const untap = typeof log.addTap === 'function' ? log.addTap((e) => logRing.push(e)) : () => {};
  let loaded;
  try {
    loaded = loadConfig(configPath);
  } catch (err) {
    untap();
    throw err;
  }
  const { cfg, path: cfgPath, dir: configDir, warnings } = loaded;
  log.info(`Domofon hub ${VERSION} – konfiguracja: ${cfgPath}`);
  for (const w of warnings) log.warn(`Uwaga: ${w}`);
  const meta = cfg._meta && typeof cfg._meta === 'object' ? cfg._meta : {};
  const processInfo = new ProcessInfo({
    configPath: cfgPath,
    configRevision: configRevision(cfg),
    configSource: typeof meta.source === 'string' ? meta.source : null,
  });
  const configAdmin = new ConfigAdmin({ file: cfgPath, dir: configDir, cfg, log: log.child('konfiguracja') });

  const appBus = bus || globalBus;
  // integrationDeps: test hook (e.g. { hikconnect: { insecureLoopback, … } }), never set by runCli
  const deps = { ...(integrationDeps && typeof integrationDeps === 'object' ? integrationDeps : {}), log: log.child('integracje'), configDir };
  const door = safeCreate('furtka', () => createDoor(cfg, deps), log);
  const gate = safeCreate('brama', () => createGate(cfg, deps), log);
  // hub 1.3.0: a switched-off door/gate keeps its integration (the ring source shares the
  // Hik-Connect session, gate state polling goes on); the TV buttons and the commands are off
  for (const [k, name] of [['door', 'Furtka'], ['gate', 'Brama']]) {
    if (cfg[k].type !== 'none' && !deviceEnabled(cfg[k])) {
      log.info(`${name} wyłączona w konfiguracji (${k}.enabled = false) – przycisk ukryty na telewizorach, polecenia odrzucane`);
    }
  }
  // §12.4: `displays` (the `tv` block becomes the default samsung-tizen display in config.js)
  const displays = safeCreate('wyświetlacze', () => createDisplays(cfg, deps), log) || [];
  // §5.8: the hikconnect-callstatus ring source shares the door's Hik-Connect client (one session,
  // one state file, one latch: polling never adds logins)
  const hikconnectClient = door && door.type === 'hikconnect' && door.client ? door.client : undefined;
  const ringSources = safeCreate('źródła dzwonka', () => createRingSources(cfg, { ...deps, hikconnectClient }), log) || [];
  const ringWarning = ringSourceWarning(ringSources.map((s) => s && s.type));
  if (ringWarning) log.warn(ringWarning);
  const notify = safeCreate('powiadomienia', () => createNotifier(cfg.notify, { log: log.child('notify') }), log);

  // §12.1/§12.2: clients (server.token = admin, config clients, paired clients in state/clients.json)
  const clients = new ClientRegistry({ cfg, stateDir: path.join(configDir, 'state'), log: log.child('klienci') });
  clients.load();
  const pairing = new PairingManager({ clients, bus: appBus, log: log.child('parowanie') });

  const pipeline = new MosaicPipeline({ mosaic: cfg.mosaic, cameras: cfg.cameras }, { log: log.child('mozaika') });
  const controller = new Controller({
    cfg,
    log: log.child('sterownik'),
    bus: appBus,
    pipeline,
    door,
    gate,
    displays,
    ringSources,
    notify,
  });
  let discovery = null;
  const power = new IdleSleepPreventer({
    enabled: cfg.host.preventIdleSleep,
    command: typeof cfg.host.caffeinatePath === 'string' && cfg.host.caffeinatePath ? cfg.host.caffeinatePath : 'caffeinate',
    log: log.child('host'),
  });
  // §13.2.2 portal-attach (only when portal.enabled && portal.attach.enabled)
  const pa = cfg.portal.attach;
  const portalAttach = new PortalAttach({ ...pa, enabled: cfg.portal.enabled && pa.enabled, log: log.child('portal'), timing: portalAttachTiming });
  const adminInfo = () => ({
    host: {
      preventIdleSleep: power.state(),
      mdns: discovery ? discovery.state() : { enabled: cfg.discovery.mdns, state: 'stopped' },
      portalAttach: portalAttach.state(),
    },
    process: processInfo.state(),
  });

  // §13.2.6 graceful self-restart; `stop` is defined below (only called from the timer)
  let restartTimer = null;
  let stopping = null;
  const requestRestart = ({ source = 'api', reason = 'api' } = {}) => {
    if (restartTimer || stopping) return false;
    const who = redact(String(source));
    log.info(reason === 'config' ? `Restart po zmianie konfiguracji (${who})` : `Restart na żądanie (${who})`);
    restartTimer = setTimeout(() => {
      if (typeof onRestart === 'function') {
        try {
          onRestart({ source: who, reason });
        } catch (err) {
          log.error(`restart: ${redact(err && err.message ? err.message : String(err))}`);
        }
        return;
      }
      stop()
        .catch((err) => log.error(`błąd przy zatrzymaniu: ${redact(err && err.message ? err.message : String(err))}`))
        .finally(() => exit(0));
    }, restartDelayMs);
    return true;
  };
  const server = createHttpServer({
    cfg,
    controller,
    pipeline,
    log: log.child('http'),
    bus: appBus,
    clients,
    pairing,
    adminInfo,
    admin: { config: configAdmin, restart: requestRestart, logs: logRing, hikconnect: door && door.type === 'hikconnect' ? door : null },
  });

  let port = cfg.server.port;
  if (listen) {
    await new Promise((resolve, reject) => {
      const fail = (err) => {
        untap();
        reject(err);
      };
      const onError = (err) => {
        server.off('listening', onListening);
        fail(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(cfg.server.port, cfg.server.bind);
    });
    port = server.address().port;
    log.info(`Nasłuchuję na http://${cfg.server.bind}:${port} (adres dla TV: ${cfg.server.publicUrl})`);
    // §12.3: advertise the port really bound (server.port 0 in tests)
    discovery = new Discovery({ discovery: cfg.discovery, title: cfg.ui.title, port, bind: cfg.server.bind, log: log.child('mdns') });
    discovery.start();
  }
  // the camera panel's ECO/FAST switch (QNAP image); read once before the controller starts
  const performanceMode = new PerformanceFile({ file: performanceFile, pipeline, configMode: cfg.mosaic.mode, log: log.child('tryb') });
  await performanceMode.start();
  controller.start();
  // §5.7 Hik-Connect door: one background check ~3 s after the start (reuses a persisted session)
  if (door && typeof door.start === 'function') {
    try {
      door.start();
    } catch (err) {
      log.error(`furtka: ${redact(err && err.message ? err.message : String(err))}`);
    }
  }
  power.start(); // §12.6 host.preventIdleSleep (macOS caffeinate)
  portalAttach.start(); // §13.2.2 (no-op unless enabled)

  const stop = () => {
    if (stopping) return stopping;
    clearTimeout(restartTimer);
    stopping = (async () => {
      log.info('Zatrzymywanie…');
      if (door && typeof door.stop === 'function') {
        try {
          door.stop();
        } catch { /* best effort */ }
      }
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
      performanceMode.stop();
      const jobs = [controller.stop(), power.stop(), portalAttach.stop()];
      if (discovery) jobs.push(discovery.stop());
      const results = await Promise.allSettled(jobs);
      for (const r of results) if (r.status === 'rejected') log.warn(`zatrzymanie: ${redact(String(r.reason && r.reason.message))}`);
      pairing.stop();
      clients.close();
      log.info('Zatrzymano.');
      untap();
    })();
    return stopping;
  };
  return {
    cfg,
    server,
    controller,
    pipeline,
    port,
    clients,
    pairing,
    displays,
    get discovery() {
      return discovery;
    },
    power,
    portalAttach,
    logRing,
    configAdmin,
    processInfo,
    requestRestart,
    stop,
  };
}

async function runCli() {
  const args = parseArgs(process.argv.slice(2));
  let app;
  let shutdown = null;
  try {
    app = await startApp({ configPath: args.config, onRestart: () => shutdown && shutdown(null) });
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Błąd konfiguracji:\n${err.problems.map((p) => ` - ${p}`).join('\n')}\n`);
      process.exit(2);
    }
    if (err && err.code === 'EADDRINUSE') {
      process.stderr.write(`Port jest już zajęty – inny proces nasłuchuje na tym porcie (${err.message}).\n`);
      process.exit(3);
    }
    process.stderr.write(`Nie można uruchomić: ${redact(err && err.stack ? err.stack : String(err))}\n`);
    process.exit(1);
  }
  // SIGINT/SIGTERM and the §13.2.6 self-restart share this path (graceful stop, exit 0, forced after 8 s)
  let down = false;
  shutdown = (signal) => {
    if (down) return;
    down = true;
    if (signal) rootLog.info(`Otrzymano ${signal}`);
    const force = setTimeout(() => {
      rootLog.warn('Zatrzymanie trwa zbyt długo – kończę natychmiast');
      killAllChildren();
      process.exit(1);
    }, 8000);
    force.unref();
    app
      .stop()
      .catch((err) => rootLog.error(`błąd przy zatrzymaniu: ${err.message}`))
      .finally(() => {
        clearTimeout(force);
        process.exit(0);
      });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    rootLog.error(`Nieobsłużony wyjątek: ${err && err.stack ? err.stack : err}`);
    killAllChildren();
    process.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    rootLog.error(`Nieobsłużone odrzucenie obietnicy: ${err && err.stack ? err.stack : err}`);
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}
if (isMainModule()) runCli();
