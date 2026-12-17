// MqttRingSource against the in-process mock broker.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { MqttRingSource, MQTT_BACKOFF_MS, PacketReader, encodeRemainingLength, buildConnect } from '../src/integrations/mqtt-ring.js';
import { startMockMqtt, topicMatches } from './mocks/mqtt-broker.js';
import { waitFor, sleep, freePort } from './mocks/util.js';

const T = { timeout: 15000 };

describe('MQTT encoding', () => {
  test('remaining length and packet reader round-trip (split chunks)', T, () => {
    assert.deepEqual([...encodeRemainingLength(0)], [0]);
    assert.deepEqual([...encodeRemainingLength(127)], [0x7f]);
    assert.deepEqual([...encodeRemainingLength(128)], [0x80, 0x01]);
    assert.deepEqual([...encodeRemainingLength(16383)], [0xff, 0x7f]);
    assert.deepEqual([...encodeRemainingLength(2097152)], [0x80, 0x80, 0x80, 0x01]);
    const pkt = buildConnect({ clientId: 'c1', username: 'u', password: 'p', keepaliveSec: 30 });
    const r = new PacketReader();
    assert.deepEqual(r.push(pkt.subarray(0, 3)), []);
    const out = r.push(pkt.subarray(3));
    assert.equal(out.length, 1);
    assert.equal(out[0].type, 1);
    // protocol name, level 4, flags: user + password + clean session, keepalive 30
    assert.deepEqual([...out[0].body.subarray(0, 10)], [0, 4, 0x4d, 0x51, 0x54, 0x54, 4, 0xc2, 0, 30]);
  });

  test('mock broker topic filters', T, () => {
    assert.ok(topicMatches('hikvision/+/call_state', 'hikvision/furtka/call_state'));
    assert.ok(!topicMatches('hikvision/+/call_state', 'hikvision/a/b/call_state'));
    assert.ok(topicMatches('hikvision/#', 'hikvision/a/b'));
    assert.ok(topicMatches('a/b', 'a/b'));
    assert.ok(!topicMatches('a/b', 'a/b/c'));
  });
});

describe('MqttRingSource', () => {
  test('connects with credentials, subscribes with a wildcard and emits ring on a matching publish', T, async () => {
    const broker = await startMockMqtt({ username: 'mq', password: 'mq-pass' });
    const src = new MqttRingSource({
      url: broker.url,
      username: 'mq',
      password: 'mq-pass',
      topic: 'hikvision/+/call_state',
      match: 'ring',
    });
    const rings = [];
    src.on('ring', (e) => rings.push(e));
    try {
      assert.equal(src.type, 'mqtt');
      assert.equal(src.state().state, 'stopped');
      src.start();
      assert.equal(src.state().state, 'connecting');
      await waitFor(() => src.state().state === 'running', { timeoutMs: 3000 });
      assert.equal(broker.connects.length, 1);
      const c = broker.connects[0];
      assert.equal(c.username, 'mq');
      assert.equal(c.password, 'mq-pass');
      assert.equal(c.keepalive, 30);
      assert.equal(c.cleanSession, true);
      assert.equal(c.level, 4);
      assert.deepEqual(broker.subscriptions.map((s) => [s.topic, s.qos]), [['hikvision/+/call_state', 0]]);

      broker.publish('hikvision/furtka/call_state', '{"status":"idle"}');
      broker.publish('hikvision/furtka/call_state', '{"status":"RINGING"}');
      broker.publish('other/topic', 'ring');
      await waitFor(() => rings.length === 1, { timeoutMs: 2000 });
      await sleep(50);
      assert.equal(rings.length, 1);
      assert.equal(rings[0].source, 'mqtt');
      assert.equal(rings[0].topic, 'hikvision/furtka/call_state');
      assert.equal(rings[0].payload, '{"status":"RINGING"}');
      assert.deepEqual(src.state(), { type: 'mqtt', state: 'running', lastStatus: '{"status":"RINGING"}', error: null });
    } finally {
      await src.stop();
      await broker.close();
    }
    assert.equal(src.state().state, 'stopped');
  });

  test('retained messages replayed on subscribe are ignored', T, async () => {
    const broker = await startMockMqtt();
    broker.publish('door/bell', 'ring', { retain: true });
    const src = new MqttRingSource({ url: broker.url, topic: 'door/#', match: '^ring$' });
    let rings = 0;
    src.on('ring', () => rings++);
    try {
      src.start();
      await waitFor(() => src.state().state === 'running', { timeoutMs: 3000 });
      await sleep(100);
      assert.equal(rings, 0);
      broker.publish('door/bell', 'ring');
      await waitFor(() => rings === 1, { timeoutMs: 2000 });
    } finally {
      await src.stop();
      await broker.close();
    }
  });

  test('reconnects after the broker drops the connection and resubscribes', T, async () => {
    const broker = await startMockMqtt();
    const src = new MqttRingSource({ url: broker.url, topic: 'bell', match: 'ring', backoffMs: [50, 100] });
    let rings = 0;
    src.on('ring', () => rings++);
    try {
      src.start();
      await waitFor(() => src.state().state === 'running', { timeoutMs: 3000 });
      broker.dropClients();
      await waitFor(() => src.state().state === 'error', { timeoutMs: 2000 });
      assert.match(src.state().error, /ponowienie/);
      await waitFor(() => src.state().state === 'running' && broker.connects.length === 2, { timeoutMs: 3000 });
      assert.equal(broker.subscriptions.length, 2);
      broker.publish('bell', 'ring');
      await waitFor(() => rings === 1, { timeoutMs: 2000 });
    } finally {
      await src.stop();
      await broker.close();
    }
  });

  test('bad credentials -> error state and backoff retries (growing delays)', T, async () => {
    const broker = await startMockMqtt({ username: 'mq', password: 'right' });
    const src = new MqttRingSource({ url: broker.url, username: 'mq', password: 'wrong', topic: 't', backoffMs: [80, 200] });
    try {
      src.start();
      await waitFor(() => src.state().state === 'error', { timeoutMs: 3000 });
      assert.match(src.state().error, /błędny login lub hasło/);
      await waitFor(() => broker.connects.length >= 3, { timeoutMs: 3000 });
      assert.ok(broker.connects.every((c) => !c.accepted));
      const [c1, c2, c3] = broker.connects;
      assert.ok(c2.at - c1.at >= 70, `first backoff ${c2.at - c1.at}`);
      assert.ok(c3.at - c2.at >= 180, `second backoff ${c3.at - c2.at}`);
    } finally {
      await src.stop();
      await broker.close();
    }
  });

  test('refused SUBSCRIBE -> error; broker unreachable -> error and keeps retrying', T, async () => {
    const broker = await startMockMqtt({ subackCode: 0x80 });
    const src = new MqttRingSource({ url: broker.url, topic: 'x', backoffMs: [5000] });
    try {
      src.start();
      await waitFor(() => src.state().state === 'error', { timeoutMs: 3000 });
      assert.match(src.state().error, /subskrypcj/);
    } finally {
      await src.stop();
      await broker.close();
    }
    const port = await freePort();
    const dead = new MqttRingSource({ url: `mqtt://127.0.0.1:${port}`, topic: 'x', backoffMs: [50] });
    try {
      dead.start();
      await waitFor(() => dead.state().state === 'error', { timeoutMs: 3000 });
      assert.match(dead.state().error, /ECONNREFUSED/);
    } finally {
      await dead.stop();
    }
  });

  test('sends PINGREQ every keepalive and DISCONNECT on stop', T, async () => {
    const broker = await startMockMqtt();
    const src = new MqttRingSource({ url: broker.url, topic: 'x', keepaliveSec: 1 });
    try {
      src.start();
      await waitFor(() => src.state().state === 'running', { timeoutMs: 3000 });
      assert.equal(broker.connects[0].keepalive, 1);
      await waitFor(() => broker.pings >= 1, { timeoutMs: 2500 });
      assert.equal(src.state().state, 'running');
      await src.stop();
      await waitFor(() => broker.disconnects === 1, { timeoutMs: 2000 });
    } finally {
      await src.stop();
      await broker.close();
    }
  });

  test('invalid config never throws from the constructor', T, async () => {
    const a = new MqttRingSource({ url: 'mqtt://127.0.0.1:1', topic: 't', match: '([' });
    a.start();
    assert.equal(a.state().state, 'error');
    assert.match(a.state().error, /match/);
    const b = new MqttRingSource({ url: 'http://x', topic: 't' });
    b.start();
    assert.equal(b.state().state, 'error');
    const c = new MqttRingSource({ url: 'not a url', topic: 't' });
    c.start();
    assert.equal(c.state().state, 'error');
    await Promise.all([a.stop(), b.stop(), c.stop()]);
    assert.deepEqual([...MQTT_BACKOFF_MS], [1000, 2000, 5000, 10000, 30000]);
  });
});
