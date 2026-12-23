import {randomUUID} from 'node:crypto';
import {TICK_RATE,MAX_REWIND_TICKS} from './game.mjs';

export const snapshotTicks = 3;

// Challenge/echo uses one server clock. A reconnect gets a fresh sampler.
// No client timestamp, claimed RTT, or requested rewind duration is trusted.
export function createLatency() {
  // Keep probing at 2 Hz even when a reply is late or lost. At most three
  // challenges fit in the one-second acceptance window, including endpoints.
  const pending=[];
  let sent=-Infinity, measured=-Infinity, rtt;
  return {
    probe(now) {
      if (now-sent<500) return;
      while (pending.length && now-pending[0].sent>1000) pending.shift();
      sent=now;
      const id=randomUUID();
      pending.push({id,sent});
      return id;
    },
    echo(value,now) {
      const index=pending.findIndex(p=>p.id===value);
      if (index<0) return;
      const elapsed=now-pending[index].sent;
      // An older, reordered echo must never replace a newer measurement.
      pending.splice(0,index+1);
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
