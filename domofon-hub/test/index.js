// Entry point for `cd server && node --test test/` (DESIGN.md §10).
//
// Node 22.x treats a directory argument to `--test` as a module path: it loads test/index.js
// instead of running every test file in the directory (without this file it fails with
// "Cannot find module …/test"). So this file runs the real suite, every test/*.test.js, in one
// nested `node --test` run. That keeps the same per-file isolation and parallelism as
// `npm test`. It streams the nested output and fails when the nested run fails.
//
// `npm test` (= node --test "test/*.test.js") does not match this file, so nothing runs twice.
// test/mocks/*.js are helpers, not test files, and are never run directly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FILES = fs
  .readdirSync(HERE)
  .filter((f) => f.endsWith('.test.js'))
  .sort()
  .map((f) => path.join(HERE, f));

test(`server suite: ${FILES.length} files test/*.test.js (nested node --test)`, { timeout: 600000 }, async () => {
  assert.ok(FILES.length > 0, 'no test/*.test.js files found');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // we run inside a test-runner child; the nested run must be a normal runner
  const child = spawn(process.execPath, ['--test', '--test-reporter=spec', ...FILES], {
    cwd: path.dirname(HERE),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let tail = '';
  const keep = (c) => {
    tail = (tail + c).slice(-20000);
  };
  child.stdout.on('data', (c) => {
    process.stdout.write(c);
    keep(c);
  });
  child.stderr.on('data', (c) => {
    process.stderr.write(c);
    keep(c);
  });
  const { code, signal } = await new Promise((resolve) => child.once('exit', (c, s) => resolve({ code: c, signal: s })));
  assert.equal(signal, null, `nested test run killed by ${signal}`);
  assert.equal(code, 0, `nested test run failed (exit ${code}); last output:\n${tail.slice(-4000)}`);
});
