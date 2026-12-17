// Fake binaries for tests (owner E): small POSIX sh scripts in a temp dir. They never touch the
// network; each one records its argv (and the bits of the environment the hub sets) to a log file.
//
//   const fb = makeFakeBinDir()                 -> { dir, path(name), envPath, cleanup() }
//   writeFakeAdb(dir, { logFile, modeFile })    -> path of `adb`
//       modes (content of modeFile): awake | asleep | dreaming | dozing | unauthorized | refused | error
//         | hang | offline-once | stale (shell hangs until `adb disconnect`, then awake)
//         | closed (shell "error: closed" until `adb disconnect`, then awake) | closed-always
//         | wake-error (`input` exits 1, the rest works)
//   writeFakeDaemon(dir, name, { logFile, modeFile }) -> path of `<name>` (dns-sd, caffeinate, …)
//       logs "<pid> <args…>" and then `exec sleep 300` (mode "exit": exits at once with code 3)
//   readLog(file) -> string[]
//   pidsFromLog(file) -> number[]
//   alive(pid), killAll(pids)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export function makeFakeBinDir(prefix = 'domofon-fakebin-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    path: (name) => path.join(dir, name),
    envPath: `${dir}${path.delimiter}${process.env.PATH || ''}`,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function writeScript(file, body) {
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

export function writeFakeAdb(dir, { logFile, modeFile }) {
  const L = q(logFile);
  const M = q(modeFile);
  return writeScript(
    path.join(dir, 'adb'),
    `
printf 'ARGS %s\\n' "$*" >> ${L}
printf 'ENV HOME=%s KEYS=%s\\n' "$HOME" "$ADB_VENDOR_KEYS" >> ${L}
mode=$(cat ${M} 2>/dev/null || echo awake)
case "$1" in
  connect)
    case "$mode" in
      unauthorized) echo "failed to authenticate to $2"; exit 1 ;;
      refused) echo "failed to connect to '$2': Connection refused"; exit 1 ;;
      hang) exec sleep 30 ;;
      stale|closed) echo "already connected to $2"; exit 0 ;;
    esac
    echo "connected to $2"
    exit 0 ;;
  disconnect)
    case "$mode" in
      stale|closed) echo awake > ${M} ;;
    esac
    echo "disconnected $2"
    exit 0 ;;
  -s)
    shift 3
    case "$mode" in
      unauthorized) echo "adb: device unauthorized." >&2; exit 1 ;;
      hang|stale) exec sleep 30 ;;
      offline-once) echo awake > ${M}; echo "adb: device offline" >&2; exit 1 ;;
      closed|closed-always) echo "error: closed" >&2; exit 1 ;;
    esac
    case "$1" in
      dumpsys)
        echo "POWER MANAGER (dumpsys power)"
        echo "  mDirty=0x0"
        case "$mode" in
          asleep) echo "  mWakefulness=Asleep" ;;
          dreaming) echo "  mWakefulness=Dreaming"; echo "  mWakefulnessChanging=false" ;;
          dozing) echo "  mWakefulnessRaw=Dozing" ;;
          *) echo "  mWakefulness=Awake" ;;
        esac
        echo "  offline timed out (unrelated dumpsys text must not be taken for an adb error)"
        exit 0 ;;
      am)
        if [ "$mode" = error ]; then
          echo "Starting: Intent { act=pl.domofon.action.RING cmp=$4 }"
          echo "Error type 3"
          echo "Error: Activity class {$4} does not exist."
          exit 0
        fi
        echo "Starting: Intent { act=pl.domofon.action.RING cmp=$4 }"
        exit 0 ;;
      input)
        if [ "$mode" = wake-error ]; then echo "java.lang.SecurityException: injecting input" >&2; exit 1; fi
        exit 0 ;;
    esac
    exit 0 ;;
esac
exit 0`,
  );
}

export function writeFakeDaemon(dir, name, { logFile, modeFile = null }) {
  const L = q(logFile);
  const modeCheck = modeFile ? `if [ "$(cat ${q(modeFile)} 2>/dev/null)" = exit ]; then exit 3; fi\n` : '';
  return writeScript(path.join(dir, name), `printf '%s %s\\n' "$$" "$*" >> ${L}\n${modeCheck}exec sleep 300`);
}

export function readLog(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

export function pidsFromLog(file) {
  return readLog(file)
    .map((l) => Number(l.split(' ')[0]))
    .filter((n) => Number.isInteger(n) && n > 0);
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function killAll(pids) {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch { /* gone */ }
  }
}
