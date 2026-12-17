// A fake `docker` CLI for the portal-attach tests (owner H). It never talks to a real Docker daemon:
// it keeps a tiny world (networks, containers) in a JSON state file and records every invocation
// (argv and DOCKER_CLI_HINTS) as one JSON line in a log file.
//
//   const fd = makeFakeDocker()   -> { dir, bin, envPath, state(), setState(patch), calls(), cleanup() }
//   writeFakeDocker(dir, { stateFile, logFile }) -> path of `docker`
//
// State: { down, hang, failCreate, failConnect,
//          networks: { <name>: { Name, Id, Labels, Internal, Driver, IPAM } },
//          containers: [ { id, labels: {…}, networks: [names] } ] }
// Supported: network inspect | network create | ps -q --filter … | inspect --type container -f … <id>
//            | network connect. Anything else exits 2 ("unsupported"), so a test notices an
// unexpected command (disconnect, rm, exec, …).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = `
const fs = require('fs');
const crypto = require('crypto');
const STATE = process.env.FAKE_DOCKER_STATE || __STATE__;
const LOG = process.env.FAKE_DOCKER_LOG || __LOG__;
const argv = process.argv.slice(2);
fs.appendFileSync(LOG, JSON.stringify({ argv, hints: process.env.DOCKER_CLI_HINTS || null }) + '\\n');
const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const save = () => fs.writeFileSync(STATE, JSON.stringify(st, null, 2));
const out = (s) => process.stdout.write(s);
const fail = (msg, code = 1) => { process.stderr.write(msg + '\\n'); process.exit(code); };
if (st.hang) { setTimeout(() => {}, 30000); return; }
if (st.down) {
  out('[]\\n');
  fail('failed to connect to the docker API at unix:///fake.sock; check if the path is correct and if the daemon is running: dial unix /fake.sock: connect: no such file or directory');
}
st.networks = st.networks || {};
st.containers = st.containers || [];
const findCtr = (id) => st.containers.find((c) => c.id === id || c.id.startsWith(id));
const [a, b] = argv;
if (a === 'network' && b === 'inspect') {
  const name = argv[2];
  const n = st.networks[name];
  if (!n) { out('[]\\n'); fail('Error response from daemon: network ' + name + ' not found'); }
  out(JSON.stringify([n], null, 4) + '\\n');
  process.exit(0);
}
if (a === 'network' && b === 'create') {
  if (st.failCreate) fail(st.failCreate);
  const rest = argv.slice(2);
  const name = rest[rest.length - 1];
  const labels = {};
  let driver = null;
  let subnet = null;
  for (let i = 0; i < rest.length - 1; i++) {
    if (rest[i] === '--label') { const [k, ...v] = rest[++i].split('='); labels[k] = v.join('='); }
    else if (rest[i] === '--driver') driver = rest[++i];
    else if (rest[i] === '--subnet') subnet = rest[++i];
    else fail('fake docker: unexpected network create flag ' + rest[i], 2);
  }
  if (st.networks[name]) fail('Error response from daemon: network with name ' + name + ' already exists');
  const Id = crypto.randomBytes(32).toString('hex');
  st.networks[name] = { Name: name, Id, Driver: driver, Internal: false, Labels: labels, IPAM: { Config: [{ Subnet: subnet }] } };
  save();
  out(Id + '\\n');
  process.exit(0);
}
if (a === 'ps') {
  const filters = [];
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '-q') continue;
    if (argv[i] === '--filter') { const f = argv[++i]; if (!f.startsWith('label=')) fail('fake docker: unexpected filter', 2); const [k, ...v] = f.slice(6).split('='); filters.push([k, v.join('=')]); continue; }
    fail('fake docker: unexpected ps flag ' + argv[i], 2);
  }
  if (!argv.includes('-q')) fail('fake docker: ps without -q', 2);
  for (const c of st.containers) if (!c.stopped && filters.every(([k, v]) => (c.labels || {})[k] === v)) out(c.id.slice(0, 12) + '\\n');
  process.exit(0);
}
if (a === 'inspect') {
  if (argv[1] !== '--type' || argv[2] !== 'container' || argv[3] !== '-f' || argv[4] !== '{{json .NetworkSettings.Networks}}' || argv.length !== 6) fail('fake docker: unexpected inspect ' + JSON.stringify(argv), 2);
  const c = findCtr(argv[5]);
  if (!c) fail('Error: No such container: ' + argv[5]);
  const nets = {};
  for (const n of c.networks || []) nets[n] = { NetworkID: (st.networks[n] || {}).Id || 'x', IPAddress: '10.0.0.2' };
  out(JSON.stringify(nets) + '\\n');
  process.exit(0);
}
if (a === 'network' && b === 'connect') {
  if (argv.length !== 4) fail('fake docker: unexpected connect ' + JSON.stringify(argv), 2);
  const [, , net, id] = argv;
  if (st.failConnect) fail(st.failConnect);
  if (!st.networks[net]) fail('Error response from daemon: network ' + net + ' not found');
  const c = findCtr(id);
  if (!c) fail('Error response from daemon: No such container: ' + id);
  c.networks = c.networks || [];
  if (c.networks.includes(net)) fail('Error response from daemon: endpoint with name x already exists in network ' + net);
  c.networks.push(net);
  save();
  process.exit(0);
}
fail('fake docker: unsupported command ' + JSON.stringify(argv), 2);
`;

export function writeFakeDocker(dir, { stateFile, logFile, name = 'docker' }) {
  const file = path.join(dir, name);
  const body = SCRIPT.replace('__STATE__', JSON.stringify(stateFile)).replace('__LOG__', JSON.stringify(logFile));
  // CommonJS on purpose: the temp dir has no package.json, and the absolute node path needs no PATH
  fs.writeFileSync(file, `#!${process.execPath}\n'use strict';\n(function () {${body}\n})();\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

export function makeFakeDocker({ prefix = 'domofon-fakedocker-', initial = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateFile = path.join(dir, 'state.json');
  const logFile = path.join(dir, 'calls.log');
  fs.writeFileSync(stateFile, JSON.stringify({ networks: {}, containers: [], ...initial }, null, 2));
  const bin = writeFakeDocker(dir, { stateFile, logFile });
  return {
    dir,
    bin,
    stateFile,
    logFile,
    envPath: `${dir}${path.delimiter}${process.env.PATH || ''}`,
    state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    setState(patch) {
      const cur = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      fs.writeFileSync(stateFile, JSON.stringify({ ...cur, ...patch }, null, 2));
    },
    calls() {
      try {
        return fs
          .readFileSync(logFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    clearCalls() {
      try {
        fs.unlinkSync(logFile);
      } catch { /* none yet */ }
    },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
