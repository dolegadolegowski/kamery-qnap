// Fire-and-forget HTTP notifications on a doorbell ring. Contract: DESIGN.md §5.6.
//
//   const notifier = createNotifier(cfg.notify, { log })
//   notifier.onRing(payload) -> Promise<[{ ok, status?, error?, code? }]>
//
// Every configured call in cfg.notify.onRing ([{ method, url, headers, body, timeoutMs? }]) is sent
// in parallel with a 3 s timeout each. It never throws or rejects; failures are logged.
// `payload` ({at, source}) is accepted for future templating and currently not sent anywhere.

import { runHttpAction } from './http-action.js';
import { safeLog, redactUrl } from './digest.js';

export const NOTIFY_TIMEOUT_MS = 3000;

export function createNotifier(notifyCfg, { log } = {}) {
  const L = safeLog(log);
  const entries = notifyCfg && Array.isArray(notifyCfg.onRing) ? notifyCfg.onRing.filter(Boolean) : [];
  return {
    get count() {
      return entries.length;
    },
    async onRing(_payload) {
      try {
        return await Promise.all(
          entries.map(async (e, i) => {
            try {
              const r = await runHttpAction({
                method: e.method || 'GET',
                url: e.url,
                headers: e.headers,
                body: e.body,
                expectStatus: e.expectStatus,
                timeoutMs: Number(e.timeoutMs) > 0 ? Number(e.timeoutMs) : NOTIFY_TIMEOUT_MS,
              });
              L.debug(`Powiadomienie #${i + 1} wysłane (HTTP ${r.status})`);
              return { ok: true, status: r.status };
            } catch (err) {
              const msg = (err && err.message) || String(err);
              L.warn(`Powiadomienie #${i + 1} (${redactUrl(e && e.url)}) nieudane: ${msg}`);
              return { ok: false, error: msg, code: err && err.code };
            }
          }),
        );
      } catch (err) {
        L.warn(`Powiadomienia nieudane: ${(err && err.message) || err}`);
        return [];
      }
    },
  };
}
