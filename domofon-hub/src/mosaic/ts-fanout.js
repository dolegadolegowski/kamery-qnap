// MPEG-TS fan-out to many HTTP clients (DESIGN.md 6.5).
//
// push() keeps 188-byte packet alignment across arbitrary chunk boundaries and
// resyncs on the 0x47 sync byte. A new client starts at the next PAT packet
// (PID 0) with payload_unit_start set, so every client sees a clean stream.

import { EventEmitter } from 'node:events';

export const TS_PACKET = 188;
const SYNC = 0x47;
export const MAX_CLIENT_BUFFER = 4 * 1024 * 1024;

/** True when the packet at `off` is a PAT (PID 0) with payload_unit_start_indicator. */
export function isPatStart(buf, off = 0) {
  return buf[off] === SYNC && (buf[off + 1] & 0x40) !== 0 && (((buf[off + 1] & 0x1f) << 8) | buf[off + 2]) === 0;
}

export class TsFanout extends EventEmitter {
  constructor({ maxClientBuffer = MAX_CLIENT_BUFFER } = {}) {
    super();
    this.maxClientBuffer = maxClientBuffer;
    this._clients = new Set();
    this._partial = Buffer.alloc(TS_PACKET);
    this._partialLen = 0;
    this.stats = { packets: 0, resyncs: 0, dropped: 0 };
  }

  clientCount() {
    return this._clients.size;
  }

  /**
   * Adds a writable (an http.ServerResponse). Returns an unsubscribe function.
   * The client is removed automatically when it closes.
   */
  addClient(res) {
    const client = { res, started: false };
    const onClose = () => remove();
    const remove = () => {
      if (!this._clients.delete(client)) return;
      res.off?.('close', onClose);
      this.emit('clients', this._clients.size);
    };
    client.remove = remove;
    this._clients.add(client);
    res.on?.('close', onClose);
    this.emit('clients', this._clients.size);
    return remove;
  }

  /** Ends every client (pipeline stop). */
  closeAll() {
    for (const c of [...this._clients]) {
      c.remove();
      try {
        c.res.end();
      } catch { /* ignore */ }
    }
    this.reset();
  }

  /** Forgets a partial packet (new encoder process). */
  reset() {
    this._partialLen = 0;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    let buf = chunk;
    if (this._partialLen > 0) {
      const need = TS_PACKET - this._partialLen;
      if (buf.length < need) {
        buf.copy(this._partial, this._partialLen);
        this._partialLen += buf.length;
        return;
      }
      buf.copy(this._partial, this._partialLen, 0, need);
      this._partialLen = 0;
      buf = buf.subarray(need);
      // _partial always starts with a sync byte; accept it if the next packet is aligned too.
      if (buf.length === 0 || buf[0] === SYNC) this._emit(Buffer.from(this._partial));
      else this.stats.resyncs++;
    }
    let i = 0;
    let runStart = -1;
    const len = buf.length;
    while (i < len) {
      if (buf[i] !== SYNC) {
        if (runStart >= 0) {
          this._emit(buf.subarray(runStart, i));
          runStart = -1;
        }
        this.stats.resyncs++;
        i = this._findSync(buf, i + 1);
        continue;
      }
      if (i + TS_PACKET > len) break;
      if (runStart < 0) runStart = i;
      i += TS_PACKET;
    }
    // i - runStart is always a whole number of packets
    if (runStart >= 0) this._emit(buf.subarray(runStart, i));
    if (i < len) {
      // the loop stopped at a sync byte with less than one packet left
      const rest = buf.subarray(i);
      if (rest[0] === SYNC && rest.length < TS_PACKET) {
        rest.copy(this._partial, 0);
        this._partialLen = rest.length;
      }
    }
  }

  _findSync(buf, from) {
    const len = buf.length;
    let j = buf.indexOf(SYNC, from);
    while (j >= 0) {
      // Prefer a candidate that is followed by another sync byte one packet later.
      if (j + TS_PACKET >= len || buf[j + TS_PACKET] === SYNC) return j;
      j = buf.indexOf(SYNC, j + 1);
    }
    return len;
  }

  _emit(run) {
    if (run.length === 0) return;
    this.stats.packets += run.length / TS_PACKET;
    for (const c of [...this._clients]) {
      let data = run;
      if (!c.started) {
        let k = -1;
        for (let off = 0; off + TS_PACKET <= run.length; off += TS_PACKET) {
          if (isPatStart(run, off)) {
            k = off;
            break;
          }
        }
        if (k < 0) continue;
        c.started = true;
        data = k === 0 ? run : run.subarray(k);
      }
      const res = c.res;
      if (res.destroyed || res.writableEnded) {
        c.remove();
        continue;
      }
      try {
        res.write(data);
      } catch {
        c.remove();
        continue;
      }
      if (res.writableLength > this.maxClientBuffer) {
        this.stats.dropped++;
        c.remove();
        try {
          res.destroy();
        } catch { /* ignore */ }
      }
    }
  }
}
