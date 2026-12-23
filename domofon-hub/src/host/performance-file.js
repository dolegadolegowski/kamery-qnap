// The ECO/FAST switch of the camera panel (QNAP image): both services run in one container and share
// a small JSON file, {mode: 'eco'|'fast'}, named by DOMOFON_PERFORMANCE_FILE.
//   fast -> the ring mosaic stays connected and encoded ('always'), so a TV gets its picture at once
//   eco  -> it runs only while somebody watches ('on-demand')
// No variable, no file or an unreadable one: the mode from config.json (mosaic.mode).

import fsp from 'node:fs/promises';
import { silentLog } from '../log.js';

export const POLL_MS = 2000;
const ENSURE_MS = 30000; // an 'always' mosaic that is down is started again this often

export class PerformanceFile {
  constructor({ file, pipeline, configMode = 'on-demand', log = silentLog, pollMs = POLL_MS, ensureMs = ENSURE_MS }) {
    this.file = file || null;
    this.pipeline = pipeline;
    this.configMode = configMode;
    this.log = log;
    this.pollMs = pollMs;
    this.ensureMs = ensureMs;
    this._timer = null;
    this._stopped = false;
    this._applied = null;
    this._ensuredAt = 0;
  }

  async _read() {
    try {
      const mode = JSON.parse(await fsp.readFile(this.file, 'utf8'))?.mode;
      if (mode === 'fast') return 'always';
      if (mode === 'eco') return 'on-demand';
    } catch { /* missing or unreadable: the configured mode */ }
    return this.configMode;
  }

  async _check() {
    const mode = await this._read();
    if (this._stopped) return;
    const now = Date.now();
    if (mode === this._applied && (mode !== 'always' || now - this._ensuredAt < this.ensureMs)) return;
    this._applied = mode;
    this._ensuredAt = now;
    // not awaited: start() settles only when the cameras and the encoder are up
    Promise.resolve(this.pipeline.setMode(mode)).catch((err) => this.log.error(`mozaika: ${err.message}`));
  }

  /** Resolves after the first read. Does nothing without a file name. */
  async start() {
    if (!this.file) return;
    const loop = async () => {
      try {
        await this._check();
      } catch (err) {
        this.log.error(`tryb pracy: ${err.message}`);
      }
      if (!this._stopped) this._timer = setTimeout(loop, this.pollMs);
    };
    await loop();
  }

  stop() {
    this._stopped = true;
    clearTimeout(this._timer);
  }
}
