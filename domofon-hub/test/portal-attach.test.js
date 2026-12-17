// portal-attach (DESIGN.md §13.2.2) against a fake `docker` (test/mocks/fake-docker.js): a missing
// network is created with the exact argv, a missing container waits, an attached container is left
// alone, a detached one is connected, Docker down backs off 5→10→30→60 s (scaled down here), a
// foreign or internal network is never used, only state changes are logged, and stop() kills a
// hanging docker call. The real Docker is never called.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PortalAttach, ATTACH_BACKOFF_MS, dockerMessage } from '../src/host/portal-attach.js';
import { liveChildren } from '../src/mosaic/camera.js';
import { memoryLogger } from '../src/log.js';
import { makeFakeDocker } from './mocks/fake-docker.js';
import { waitFor } from './mocks/util.js';

const PROJECT = 'portal-service-domofon';
const SERVICE = 'web';
const CID = 'c0ffee0123456789abcdef0123456789';
const OTHER = 'deadbeef0123456789abcdef01234567';
const OUR_LABELS = { 'com.docker.compose.project': PROJECT, 'com.docker.compose.service': SERVICE };

function setup(t, initial = {}) {
  const fd = makeFakeDocker({ initial });
  t.after(() => fd.cleanup());
  return fd;
}

function attacher(fd, extra = {}) {
  const log = memoryLogger('debug');
  const pa = new PortalAttach({
    enabled: true,
    docker: fd.bin,
    network: 'domofon-egress',
    subnet: '10.231.0.0/24',
    project: PROJECT,
    service: SERVICE,
    intervalSec: 5,
    log,
    timing: { intervalMs: 40, backoffMs: [60, 120, 240, 480], execTimeoutMs: 5000 },
    ...extra,
  });
  return { pa, log };
}

const argvs = (fd) => fd.calls().map((c) => c.argv);
const egress = (extra = {}) => ({
  Name: 'domofon-egress',
  Id: 'n1',
  Driver: 'bridge',
  Internal: false,
  Labels: { 'portal.purpose': 'domofon-egress', 'portal.service': 'domofon' },
  ...extra,
});

test('defaults: back-off 5, 10, 30, 60 s and the documented argv shape', () => {
  assert.deepEqual([...ATTACH_BACKOFF_MS], [5000, 10000, 30000, 60000]);
  const pa = new PortalAttach({});
  assert.equal(pa.intervalMs, 5000);
  assert.equal(pa.execTimeoutMs, 10000);
  assert.deepEqual(pa.state(), {
    enabled: true,
    state: 'stopped',
    container: null,
    network: 'domofon-egress',
    lastAttachAt: null,
    attachCount: 0,
    error: null,
    checkedAt: null,
  });
  assert.equal(dockerMessage('\n  Error response from daemon: x\u0007\nsecond'), 'Error response from daemon: x');
});

test('missing network: created with the exact argv (subnet, labels), then the container is connected', async (t) => {
  const fd = setup(t, { containers: [{ id: CID, labels: OUR_LABELS, networks: [`${PROJECT}_service_internal`] }] });
  const { pa, log } = attacher(fd);
  const delay = await pa.tick();
  assert.equal(delay, 40, 'a good pass waits intervalSec');
  assert.deepEqual(argvs(fd), [
    ['network', 'inspect', 'domofon-egress'],
    ['network', 'create', '--driver', 'bridge', '--subnet', '10.231.0.0/24', '--label', 'portal.purpose=domofon-egress', '--label', 'portal.service=domofon', 'domofon-egress'],
    ['ps', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--filter', `label=com.docker.compose.service=${SERVICE}`],
    ['inspect', '--type', 'container', '-f', '{{json .NetworkSettings.Networks}}', CID.slice(0, 12)],
    ['network', 'connect', 'domofon-egress', CID.slice(0, 12)],
  ]);
  assert.ok(fd.calls().every((c) => c.hints === 'false'), 'DOCKER_CLI_HINTS=false');
  const st = pa.state();
  assert.equal(st.state, 'attached');
  assert.equal(st.container, CID.slice(0, 12));
  assert.equal(st.attachCount, 1);
  assert.ok(Number.isFinite(st.lastAttachAt) && Number.isFinite(st.checkedAt));
  assert.equal(st.error, null);
  const world = fd.state();
  assert.deepEqual(world.networks['domofon-egress'].Labels, { 'portal.purpose': 'domofon-egress', 'portal.service': 'domofon' });
  assert.equal(world.networks['domofon-egress'].IPAM.Config[0].Subnet, '10.231.0.0/24');
  assert.deepEqual(world.containers[0].networks, [`${PROJECT}_service_internal`, 'domofon-egress']);
  assert.ok(log.lines.some((l) => /utworzono sieć domofon-egress \(10\.231\.0\.0\/24\)/.test(l)));
  assert.ok(log.lines.some((l) => /podłączono kontener c0ffee012345/.test(l)));

  // second pass: already attached -> inspect only, no connect, nothing new logged
  fd.clearCalls();
  const before = log.lines.length;
  await pa.tick();
  assert.deepEqual(
    argvs(fd).map((a) => a.slice(0, 2).join(' ')),
    ['network inspect', 'ps -q', 'inspect --type'],
  );
  assert.equal(pa.state().attachCount, 1);
  assert.equal(log.lines.length, before, 'no log line when nothing changed');
});

test('no container yet: state no-container (normal interval), then attached once the Portal starts it', async (t) => {
  const fd = setup(t, { networks: { 'domofon-egress': egress() }, containers: [{ id: OTHER, labels: { 'com.docker.compose.project': 'portal-service-imou', 'com.docker.compose.service': 'web' }, networks: [] }] });
  const { pa, log } = attacher(fd);
  assert.equal(await pa.tick(), 40);
  assert.equal(pa.state().state, 'no-container');
  assert.equal(pa.state().container, null);
  assert.ok(!argvs(fd).some((a) => a[0] === 'network' && a[1] === 'create'), 'an existing network is not created again');
  assert.ok(log.lines.some((l) => /brak działającego kontenera portal-service-domofon\/web/.test(l)));
  const st = fd.state();
  st.containers.push({ id: CID, labels: OUR_LABELS, networks: [] });
  fd.setState({ containers: st.containers });
  await pa.tick();
  assert.equal(pa.state().state, 'attached');
  // the other project's container was never inspected or connected
  for (const a of argvs(fd)) assert.ok(!a.join(' ').includes(OTHER.slice(0, 12)), `touched another container: ${a.join(' ')}`);
  assert.deepEqual(fd.state().containers.find((c) => c.id === OTHER).networks, []);
});

test('already attached: nothing is connected and attachCount stays 0', async (t) => {
  const fd = setup(t, { networks: { 'domofon-egress': egress() }, containers: [{ id: CID, labels: OUR_LABELS, networks: ['x', 'domofon-egress'] }] });
  const { pa } = attacher(fd);
  await pa.tick();
  assert.equal(pa.state().state, 'attached');
  assert.equal(pa.state().attachCount, 0);
  assert.ok(!argvs(fd).some((a) => a[1] === 'connect'));
});

test('a recreated container (Portal restart) is attached again', async (t) => {
  const fd = setup(t, { networks: { 'domofon-egress': egress() }, containers: [{ id: CID, labels: OUR_LABELS, networks: [] }] });
  const { pa } = attacher(fd);
  await pa.tick();
  assert.equal(pa.state().attachCount, 1);
  fd.setState({ containers: [{ id: OTHER, labels: OUR_LABELS, networks: [] }] });
  await pa.tick();
  assert.equal(pa.state().state, 'attached');
  assert.equal(pa.state().container, OTHER.slice(0, 12));
  assert.equal(pa.state().attachCount, 2);
});

test('Docker down: waiting with back-off 60→120→240→480 (scaled), logged once, recovers', async (t) => {
  const fd = setup(t, { down: true, networks: { 'domofon-egress': egress() }, containers: [{ id: CID, labels: OUR_LABELS, networks: [] }] });
  const { pa, log } = attacher(fd);
  const delays = [];
  for (let i = 0; i < 5; i++) delays.push(await pa.tick());
  assert.deepEqual(delays, [60, 120, 240, 480, 480]);
  const st = pa.state();
  assert.equal(st.state, 'waiting');
  assert.match(st.error, /Docker nie odpowiada/);
  assert.equal(argvs(fd).length, 5, 'one docker call per pass while it is down');
  assert.equal(log.lines.filter((l) => /Docker nie odpowiada/.test(l)).length, 1, 'only the change is logged');
  fd.setState({ down: false });
  assert.equal(await pa.tick(), 40, 'back to the normal interval');
  assert.equal(pa.state().state, 'attached');
  assert.equal(pa.state().error, null);
});

test('a foreign network with the same name (no label) or an internal one is never used', async (t) => {
  const fd = setup(t, {
    networks: { 'domofon-egress': egress({ Labels: { 'portal.purpose': 'camera-egress' } }) },
    containers: [{ id: CID, labels: OUR_LABELS, networks: [] }],
  });
  const { pa } = attacher(fd);
  assert.equal(await pa.tick(), 60, 'errors back off');
  assert.equal(pa.state().state, 'error');
  assert.match(pa.state().error, /nie ma etykiety portal\.purpose=domofon-egress/);
  assert.deepEqual(argvs(fd), [['network', 'inspect', 'domofon-egress']], 'no ps, no connect, no create');
  fd.setState({ networks: { 'domofon-egress': egress({ Internal: true }) } });
  fd.clearCalls();
  await pa.tick();
  assert.equal(pa.state().state, 'error');
  assert.match(pa.state().error, /wewnętrzna/);
  assert.equal(argvs(fd).length, 1);
  assert.deepEqual(fd.state().containers[0].networks, []);
});

test('docker failures: create refused (subnet overlap), connect refused, docker binary missing', async (t) => {
  const fd = setup(t, { failCreate: 'Error response from daemon: invalid pool request: Pool overlaps with other one on this address space', containers: [{ id: CID, labels: OUR_LABELS, networks: [] }] });
  const { pa } = attacher(fd);
  await pa.tick();
  assert.equal(pa.state().state, 'error');
  assert.match(pa.state().error, /nie można utworzyć sieci domofon-egress: Error response from daemon: invalid pool request: Pool overlaps/);
  fd.setState({ failCreate: '', failConnect: 'Error response from daemon: boom' });
  await pa.tick();
  assert.equal(pa.state().state, 'error');
  assert.match(pa.state().error, /docker network connect domofon-egress c0ffee012345: Error response from daemon: boom/);
  assert.equal(pa.state().attachCount, 0);

  const { pa: none } = attacher(fd, { docker: `${fd.dir}/no-such-docker` });
  await none.tick();
  assert.equal(none.state().state, 'error');
  assert.match(none.state().error, /nie znaleziono programu docker/);
});

test('docker found on PATH (env PATH), and the loop itself: start → attached, stop → stopped', async (t) => {
  const fd = setup(t, { containers: [{ id: CID, labels: OUR_LABELS, networks: [] }] });
  const { pa, log } = attacher(fd, { docker: 'docker', env: { ...process.env, PATH: fd.envPath } });
  pa.start();
  assert.equal(pa.state().state, 'waiting', 'before the first pass');
  await waitFor(() => pa.state().state === 'attached', { timeoutMs: 5000, message: 'attached' });
  // several more passes, all quiet
  const n = fd.calls().length;
  await waitFor(() => fd.calls().length >= n + 6, { timeoutMs: 5000, message: 'more passes' });
  await pa.stop();
  assert.equal(pa.state().state, 'stopped');
  const after = fd.calls().length;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(fd.calls().length, after, 'no docker call after stop()');
  assert.equal(log.lines.filter((l) => /podłączono kontener/.test(l)).length, 1);
  assert.equal(log.lines.filter((l) => /jest podłączony do sieci/.test(l)).length, 1, 'the steady state is logged once');
});

test('a hanging docker is killed after the timeout (waiting), and stop() kills one in flight', async (t) => {
  const fd = setup(t, { hang: true });
  const { pa } = attacher(fd, { timing: { intervalMs: 40, backoffMs: [60], execTimeoutMs: 300 } });
  const t0 = Date.now();
  await pa.tick();
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(pa.state().state, 'waiting');
  assert.match(pa.state().error, /brak odpowiedzi/);

  const { pa: slow } = attacher(fd, { timing: { intervalMs: 40, backoffMs: [60], execTimeoutMs: 20000 } });
  slow.start();
  await waitFor(() => fd.calls().length >= 2, { timeoutMs: 3000, message: 'docker started' });
  const t1 = Date.now();
  await slow.stop();
  assert.ok(Date.now() - t1 < 2000, 'stop does not wait for the docker timeout');
  await waitFor(() => !liveChildren().some((c) => c.spawnfile === fd.bin), { timeoutMs: 3000, message: 'no docker child left' });
  assert.equal(slow.state().state, 'stopped');
});

test('disabled: start() does nothing and state says so', async (t) => {
  const fd = setup(t);
  const { pa } = attacher(fd, { enabled: false });
  pa.start();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fd.calls().length, 0);
  assert.equal(pa.state().enabled, false);
  assert.equal(pa.state().state, 'stopped');
  await pa.stop();
});
