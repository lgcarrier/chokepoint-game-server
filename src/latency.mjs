import {randomUUID} from 'node:crypto';
import {TICK_RATE,MAX_REWIND_TICKS} from './game.mjs';

export const snapshotTicks = 3;

// Challenge/echo uses one server clock. A reconnect gets a fresh sampler.
// No client timestamp, claimed RTT, or requested rewind duration is trusted.
export function createLatency() {
  let id, sent=-Infinity, measured=-Infinity, rtt;
  return {
    probe(now) {
      if (now-sent < (id ? 1500 : 500)) return;
      sent=now;
      id=randomUUID();
      return id;
    },
    echo(value,now) {
      if (!id || value!==id) return;
      id=null;
      const elapsed=now-sent;
      if (elapsed<0 || elapsed>1000) return;
      rtt=now-measured>2000 ? elapsed : (elapsed+rtt)/2;
      measured=now;
    },
    estimate(now) { return now-measured<=2000 ? rtt : undefined; },
  };
}

// Targets were rendered one snapshot behind the latest update. Allow two
// ticks for sampling and scheduling variance, subject to the hard game cap.
// Outdated frames after suspension get current-world traces.
export function shotTick(tick,viewTick,rtt) {
  if (!Number.isFinite(viewTick) || viewTick<0 || viewTick>tick ||
      !Number.isFinite(rtt) || rtt<0 || tick-viewTick>2*MAX_REWIND_TICKS) return;
  const allowance=Math.min(MAX_REWIND_TICKS,Math.ceil(rtt*TICK_RATE/1000)+snapshotTicks+2);
  return Math.max(tick-allowance,viewTick);
}
