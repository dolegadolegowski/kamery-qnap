// Application event bus.
//
// Events emitted by the controller:
//   'ring'          { at, source }
//   'action'        { kind, cmd, ok, error, at, source, ms }
//   'state-changed' (no payload) - something in controller.state() may have changed
// Events emitted by the pairing manager (§12.2), forwarded to admin SSE clients as `event: pair`:
//   'pair-request'  { requestId, name, kind, ip, code, at, expiresAt, state:'pending' }
//   'pair-update'   { requestId, state:'approved'|'rejected'|'expired', clientId?, at }

import { EventEmitter } from 'node:events';

export function createBus() {
  const b = new EventEmitter();
  b.setMaxListeners(200);
  return b;
}

export const bus = createBus();
