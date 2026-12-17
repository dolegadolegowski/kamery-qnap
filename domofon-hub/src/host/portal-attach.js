// portal-attach (DESIGN.md §13.2.2): keeps the Domofon bridge container of Portal Usług attached to
// a non-internal Docker network, so it reaches the hub at http://host.docker.internal:<port>.
// Portal package containers may only join internal networks, and every Portal restart/update
// recreates the container (dropping an attachment made by hand), hence a loop ("imou pattern").
//
//   const pa = new PortalAttach({ enabled, docker, network, subnet, project, service, intervalSec, log })
//   pa.start(); await pa.stop(); pa.state(); await pa.tick()  (one pass, for tests)
//
// It is a supervised loop inside the hub, not a child daemon. Every pass runs the docker CLI with
// execFile (no shell, 10 s timeout, SIGKILL on timeout, child registered for kill-on-exit):
//   1. docker network inspect <network>
//   2. missing: docker network create --driver bridge --subnet <subnet>
//               --label portal.purpose=domofon-egress --label portal.service=domofon <network>
//   3. docker ps -q --filter label=com.docker.compose.project=<project>
//                   --filter label=com.docker.compose.service=<service>
//   4. docker inspect --type container -f '{{json .NetworkSettings.Networks}}' <id>
//   5. not attached: docker network connect <network> <id>
// It never touches another container or network: an existing network of that name is used only
// when it carries the label portal.purpose=domofon-egress and is not internal; container ids come
// only from the compose-label filter. Nothing is ever disconnected or removed.
//
// Docker errors (Docker Desktop stopped, timeouts) back off 5 → 10 → 30 → 60 s; a good pass goes
// back to intervalSec. Only state CHANGES are logged.
//
// state() -> { enabled, state: 'attached'|'waiting'|'no-container'|'error'|'stopped', container,
//              network, lastAttachAt, attachCount, error, checkedAt }
//   waiting: before the first pass, or Docker does not answer (error says why)

import { execFile } from 'node:child_process';
import { trackChild } from '../mosaic/camera.js';
import { redact, silentLog } from '../log.js';
import { PORTAL_ATTACH_DEFAULTS } from '../config.js';

export const ATTACH_BACKOFF_MS = Object.freeze([5000, 10000, 30000, 60000]);
export const DOCKER_TIMEOUT_MS = 10000;
export const EGRESS_LABELS = Object.freeze({ 'portal.purpose': 'domofon-egress', 'portal.service': 'domofon' });

const ID_RE = /^[0-9a-f]{12,64}$/;
const DOWN_RE =
  /cannot connect to the docker daemon|failed to connect to the docker api|is the docker daemon running|error during connect|docker desktop is (?:not running|starting|stopped|shutting down)|dial unix|connection refused/i;
const MISSING_NET_RE = /no such network|network \S+ not found/i;
const MISSING_CTR_RE = /no such container|no such object/i;
const ALREADY_RE = /already exists in network|endpoint with name .* already exists|is already connected/i;

/** One readable line of docker's stderr (no control characters, at most 200 characters). */
export function dockerMessage(text) {
  const line = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/[\p{Cc}\p{Cf}]/gu, '').trim())
    .find(Boolean);
  if (!line) return '';
  const short = line.length > 200 ? `${line.slice(0, 200)}…` : line;
  return redact(short);
}

export class PortalAttach {
  /**
   * @param {object} o normalized cfg.portal.attach plus
   * @param {object} [o.log]
   * @param {object} [o.env] environment for docker (default process.env; PATH is used to find `docker`)
   * @param {object} [o.timing] tests: { intervalMs, backoffMs: [..], execTimeoutMs }
   */
  constructor({
    enabled = true,
    docker = PORTAL_ATTACH_DEFAULTS.docker,
    network = PORTAL_ATTACH_DEFAULTS.network,
    subnet = PORTAL_ATTACH_DEFAULTS.subnet,
    project = PORTAL_ATTACH_DEFAULTS.project,
    service = PORTAL_ATTACH_DEFAULTS.service,
    intervalSec = PORTAL_ATTACH_DEFAULTS.intervalSec,
    log = silentLog,
    env,
    timing = {},
  } = {}) {
    this.enabled = !!enabled;
    this.docker = docker || 'docker';
    this.network = network;
    this.subnet = subnet;
    this.project = project;
    this.service = service;
    this.log = log;
    this.env = { ...(env || process.env), DOCKER_CLI_HINTS: 'false' };
    this.intervalMs = timing.intervalMs ?? intervalSec * 1000;
    this.backoffMs = Array.isArray(timing.backoffMs) && timing.backoffMs.length ? timing.backoffMs : ATTACH_BACKOFF_MS;
    this.execTimeoutMs = timing.execTimeoutMs ?? DOCKER_TIMEOUT_MS;
    this._want = false;
    this._stopping = false;
    this._timer = null;
    this._child = null;
    this._pass = null;
    this._fails = 0;
    this._state = 'stopped';
    this._container = null;
    this._error = null;
    this._lastAttachAt = null;
    this._attachCount = 0;
    this._checkedAt = null;
    this._logKey = null;
    this._nextDelayMs = null;
  }

  start() {
    if (!this.enabled || this._want) return;
    this._want = true;
    this._stopping = false;
    this._fails = 0;
    this._state = 'waiting';
    this._error = null;
    this.log.info(`portal-attach: pilnuję podłączenia kontenera ${this.project}/${this.service} do sieci ${this.network}`);
    this._schedule(0);
  }

  async stop() {
    this._want = false;
    this._stopping = true;
    clearTimeout(this._timer);
    this._timer = null;
    const child = this._child;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch { /* gone */ }
    }
    if (this._pass) await this._pass.catch(() => {});
    this._state = 'stopped';
    this._container = null;
  }

  state() {
    return {
      enabled: this.enabled,
      state: this.enabled ? this._state : 'stopped',
      container: this._container,
      network: this.network,
      lastAttachAt: this._lastAttachAt,
      attachCount: this._attachCount,
      error: this._error,
      checkedAt: this._checkedAt,
    };
  }

  _schedule(ms) {
    if (!this._want) return;
    this._nextDelayMs = ms;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._pass = this.tick().finally(() => {
        this._pass = null;
      });
      this._pass.then((delay) => this._schedule(delay)).catch(() => this._schedule(this.backoffMs[this.backoffMs.length - 1]));
    }, ms);
    this._timer.unref?.();
  }

  /** Runs one reconcile pass; resolves to the delay before the next one (ms). Never rejects. */
  async tick() {
    let outcome;
    try {
      outcome = await this._reconcile();
    } catch (err) {
      outcome = { state: 'error', error: `portal-attach: ${redact(err && err.message ? err.message : String(err))}`, fail: true };
    }
    this._checkedAt = Date.now();
    if (outcome.stopped) return this.intervalMs;
    this._set(outcome.state, outcome.container ?? null, outcome.error ?? null);
    if (outcome.fail) {
      this._fails++;
      return this.backoffMs[Math.min(this._fails - 1, this.backoffMs.length - 1)];
    }
    this._fails = 0;
    return this.intervalMs;
  }

  _set(state, container, error) {
    this._state = state;
    this._container = container;
    this._error = error;
    const key = `${state}|${container || ''}|${error || ''}`;
    if (key === this._logKey) return;
    this._logKey = key;
    if (state === 'attached') this.log.info(`portal-attach: kontener ${container} jest podłączony do sieci ${this.network}`);
    else if (state === 'no-container') this.log.info(`portal-attach: brak działającego kontenera ${this.project}/${this.service} – czekam (usługa Domofon w Portalu nie działa?)`);
    else if (state === 'waiting') this.log.warn(`portal-attach: ${error || 'czekam na Dockera'}`);
    else this.log.warn(`portal-attach: ${error || 'błąd'}`);
  }

  _docker(args) {
    return new Promise((resolve) => {
      if (this._stopping) {
        resolve({ ok: false, kind: 'stopped', message: '' });
        return;
      }
      let child;
      const done = (err, stdout, stderr) => {
        if (this._child === child) this._child = null;
        if (!err) {
          resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') });
          return;
        }
        resolve({ ok: false, ...this._classify(err, stderr) });
      };
      try {
        child = execFile(
          this.docker,
          args,
          { env: this.env, timeout: this.execTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' },
          done,
        );
      } catch (err) {
        resolve({ ok: false, ...this._classify(err, '') });
        return;
      }
      trackChild(child);
      this._child = child;
    });
  }

  _classify(err, stderr) {
    const text = String(stderr || '');
    if (err && err.code === 'ENOENT') return { kind: 'no-docker', message: `nie znaleziono programu docker (${this.docker}) – ustaw portal.attach.docker` };
    if (this._stopping) return { kind: 'stopped', message: '' };
    if (err && (err.killed || err.signal === 'SIGKILL')) {
      return { kind: 'down', message: `Docker nie odpowiada (brak odpowiedzi w ${Math.round(this.execTimeoutMs / 1000)} s)` };
    }
    if (DOWN_RE.test(text)) return { kind: 'down', message: 'Docker nie odpowiada – czekam (Docker Desktop wyłączony?)' };
    if (MISSING_NET_RE.test(text)) return { kind: 'missing', message: dockerMessage(text) };
    if (MISSING_CTR_RE.test(text)) return { kind: 'gone', message: dockerMessage(text) };
    if (ALREADY_RE.test(text)) return { kind: 'already', message: dockerMessage(text) };
    const msg = dockerMessage(text) || (err && err.code !== undefined ? `kod wyjścia ${err.code}` : redact(String(err && err.message)));
    return { kind: 'failed', message: msg };
  }

  _fail(r, what) {
    if (r.kind === 'stopped') return { stopped: true };
    if (r.kind === 'down') return { state: 'waiting', error: r.message, fail: true };
    return { state: 'error', error: `${what}: ${r.message}`, fail: true };
  }

  async _reconcile() {
    // 1–2: the egress network, created on first use
    const ni = await this._docker(['network', 'inspect', this.network]);
    if (!ni.ok && ni.kind === 'missing') {
      const cr = await this._docker([
        'network',
        'create',
        '--driver',
        'bridge',
        '--subnet',
        this.subnet,
        '--label',
        `portal.purpose=${EGRESS_LABELS['portal.purpose']}`,
        '--label',
        `portal.service=${EGRESS_LABELS['portal.service']}`,
        this.network,
      ]);
      if (!cr.ok) return this._fail(cr, `nie można utworzyć sieci ${this.network}`);
      this.log.info(`portal-attach: utworzono sieć ${this.network} (${this.subnet})`);
    } else if (!ni.ok) {
      return this._fail(ni, `docker network inspect ${this.network}`);
    } else {
      let net;
      try {
        const arr = JSON.parse(ni.stdout);
        net = Array.isArray(arr) ? arr[0] : null;
      } catch {
        net = null;
      }
      if (!net || net.Name !== this.network) return { state: 'error', error: `docker network inspect ${this.network}: nieoczekiwana odpowiedź`, fail: true };
      const labels = net.Labels && typeof net.Labels === 'object' ? net.Labels : {};
      if (labels['portal.purpose'] !== EGRESS_LABELS['portal.purpose']) {
        return {
          state: 'error',
          error: `sieć ${this.network} istnieje, ale nie ma etykiety portal.purpose=${EGRESS_LABELS['portal.purpose']} – nie używam cudzej sieci (zmień portal.attach.network)`,
          fail: true,
        };
      }
      if (net.Internal === true) {
        return { state: 'error', error: `sieć ${this.network} jest wewnętrzna (internal) – kontener nie dosięgnie huba; usuń ją, a hub utworzy ją ponownie`, fail: true };
      }
    }
    if (this._stopping) return { stopped: true };

    // 3: the bridge container(s) of the Portal service, found only by their compose labels
    const ps = await this._docker([
      'ps',
      '-q',
      '--filter',
      `label=com.docker.compose.project=${this.project}`,
      '--filter',
      `label=com.docker.compose.service=${this.service}`,
    ]);
    if (!ps.ok) return this._fail(ps, 'docker ps');
    const ids = [...new Set(ps.stdout.split(/\s+/).filter((id) => ID_RE.test(id)))];
    if (!ids.length) return { state: 'no-container' };

    // 4–5: attach each one that is not attached yet
    const attached = [];
    for (const id of ids) {
      if (this._stopping) return { stopped: true };
      const ins = await this._docker(['inspect', '--type', 'container', '-f', '{{json .NetworkSettings.Networks}}', id]);
      if (!ins.ok) {
        if (ins.kind === 'gone') continue; // removed between ps and inspect (Portal recreating it)
        return this._fail(ins, `docker inspect ${id.slice(0, 12)}`);
      }
      let nets = null;
      try {
        nets = JSON.parse(ins.stdout.trim() || 'null');
      } catch {
        nets = null;
      }
      if (nets && typeof nets === 'object' && Object.hasOwn(nets, this.network)) {
        attached.push(id);
        continue;
      }
      const con = await this._docker(['network', 'connect', this.network, id]);
      if (!con.ok && con.kind !== 'already') {
        if (con.kind === 'gone') continue;
        return this._fail(con, `docker network connect ${this.network} ${id.slice(0, 12)}`);
      }
      if (con.ok) {
        this._attachCount++;
        this._lastAttachAt = Date.now();
        this.log.info(`portal-attach: podłączono kontener ${id.slice(0, 12)} (${this.project}/${this.service}) do sieci ${this.network}`);
      }
      attached.push(id);
    }
    if (!attached.length) return { state: 'no-container' };
    return { state: 'attached', container: attached[0].slice(0, 12) };
  }
}
