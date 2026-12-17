// `state().process` for admin clients (DESIGN.md §13.2.7): pid, uptime, memory, CPU and the config
// the process runs with.
//
//   const p = new ProcessInfo({ configPath, configRevision, configSource })
//   p.state() -> { pid, startedAt, uptimeSec, rssMB, heapMB, cpuPercent, node, platform, arch,
//                  configPath, configRevision, configSource }
//
// cpuPercent is the process CPU time (user + system, all threads; 100 = one core) over the wall time
// since the previous sample. A sample younger than `minSampleMs` (1 s) is reused, so a burst of
// state() calls (SSE fan-out) still reports a meaningful value; the first call covers the whole
// process lifetime.

const round1 = (n) => Math.round(n * 10) / 10;

export class ProcessInfo {
  constructor({ configPath = null, configRevision = null, configSource = null, minSampleMs = 1000 } = {}) {
    this.configPath = configPath;
    this.configRevision = configRevision;
    this.configSource = configSource;
    this.minSampleMs = minSampleMs;
    this.startedAt = Math.round(Date.now() - process.uptime() * 1000);
    this._prev = { t: process.hrtime.bigint() - BigInt(Math.round(process.uptime() * 1e9)), cpu: { user: 0, system: 0 } };
    this._cpuPercent = null;
  }

  _cpu() {
    const t = process.hrtime.bigint();
    const wallUs = Number(t - this._prev.t) / 1000;
    if (this._cpuPercent !== null && wallUs < this.minSampleMs * 1000) return this._cpuPercent;
    const cpu = process.cpuUsage();
    const usedUs = cpu.user - this._prev.cpu.user + (cpu.system - this._prev.cpu.system);
    this._cpuPercent = wallUs > 0 ? round1(Math.max(0, (usedUs / wallUs) * 100)) : 0;
    this._prev = { t, cpu };
    return this._cpuPercent;
  }

  state() {
    let rss = 0;
    let heap = 0;
    try {
      const m = process.memoryUsage();
      rss = m.rss;
      heap = m.heapUsed;
    } catch { /* ignore */ }
    return {
      pid: process.pid,
      startedAt: this.startedAt,
      uptimeSec: Math.round(process.uptime()),
      rssMB: round1(rss / 1048576),
      heapMB: round1(heap / 1048576),
      cpuPercent: this._cpu(),
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      configPath: this.configPath,
      configRevision: this.configRevision,
      configSource: this.configSource,
    };
  }
}
