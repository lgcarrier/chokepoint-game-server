import { randomUUID } from 'node:crypto';
import { createFrimasSimulation, TICK_RATE, MAX_REWIND_TICKS, modes, seed } from './game.mjs';
import { createLatency, shotTick, snapshotTicks } from './latency.mjs';
import { createJournal, snapshot } from './snapshots.mjs';

const tickMs = 1000/TICK_RATE;
const inputLifetimeMs = 250;

// Consume at most one new command per tick. A short queue preserves press /
// release edges during bursts. Superseded movement never builds up indefinitely.
function repeats(a,b) {
  if (a.buy || a.drop || a.weapon || Object.keys(a).length!==Object.keys(b).length) return false;
  return Object.keys(a).every(key=>a[key]===b[key]);
}

function receive(game,seat,packet) {
  const {seq,input,viewTick} = packet;
  if (viewTick!==undefined && (!Number.isFinite(viewTick) || viewTick<0 || viewTick>seat.lastSentTick)) return false;
  if (packet.type!=='input' || !Number.isSafeInteger(seq) || seq<1 ||
      Object.keys(packet).some(k=>!['type','seq','input','viewTick'].includes(k))) return false;
  if (seq<=seat.latest) return true;
  try { game.validateInput(seat.id,input); }
  catch { return false; }
  seat.latest = seq;
  // A 60 Hz sender cannot drain a jitter backlog by itself. Coalesce only
  // repeated holds, never a distinct press, release or inventory operation.
  const queue=seat.queue;
  if (queue.length>=2 && repeats(queue.at(-1).input,input)) queue.pop();
  if (queue.length>=6) queue.shift();
  seat.queue.push({seq,input,viewTick,until:performance.now()+inputLifetimeMs});
  return true;
}

function consume(seat,now,tick) {
  while (seat.queue.length && seat.queue[0].until<now) seat.queue.shift();
  const next = seat.queue.shift();
  if (!next) {
    if (!seat.held || seat.held.until<now) return {input:{}};
    // Repeated automatic fire advances with the server, never reuses the
    // same old target pose when a fresh command is missing.
    const {input,viewTick,applied}=seat.held;
    return {input,viewTick:viewTick===undefined ? undefined : viewTick+(tick-applied)};
  }
  seat.ack = next.seq;
  // Only repeat continuous controls. Transactions must be explicit.
  const {buy,drop,weapon,...input} = next.input;
  seat.held = {input,until:next.until,viewTick:next.viewTick,applied:tick};
  return next;
}

// The rolling sample includes simulation, visibility checks, serialization
// and synchronous sends. Report the completed window every half second.
function createTiming() {
  const size=TICK_RATE*2;
  const costs=new Float64Array(size), ends=new Float64Array(size);
  let count=0,start,serverHz=0,stepP99Ms=0;
  return {
    start(now) { start=now; },
    finish(began) {
      const now=performance.now();
      const slot=count%size;
      costs[slot]=now-began;
      if (count>=size) start=ends[slot];
      ends[slot]=now;
      if (++count%(TICK_RATE/2)) return;
      const n=Math.min(count,size);
      const sorted=costs.slice(0,n).sort();
      stepP99Ms=Math.round(sorted[Math.ceil(n*.99)-1]*100)/100;
      serverHz=now>start ? Math.round(n*10000/(now-start))/10 : 0;
    },
    report(packet) {
      packet.serverHz=serverHz;
      packet.stepP99Ms=stepP99Ms;
      return packet;
    },
  };
}

export function createRoom(mode,{reserveMs=30_000,fairPlay=false}={}) {
  const restricted=mode==='versus' && fairPlay===true;
  const timing=createTiming();
  const journal = createJournal();
  const humans = modes.get(mode);
  const game = createFrimasSimulation({seed,humans,maxRewindTicks:MAX_REWIND_TICKS,onEquipment:journal.onEquipment});
  if (!game.movementState || !MAX_REWIND_TICKS) throw Error('Rebuild chokepoint-game with Phase 4 support');
  const seats = humans.map(id=>({id}));
  let status='waiting', deadline, observer;
  journal.drain(game);

  function send(seat,events) {
    if (!seat.client) return;
    const packet=timing.report(snapshot(game,status,seat.id,seat.ack,events,restricted));
    const now=performance.now();
    packet.probe=seat.latency.probe(now);
    packet.latencyMs=seat.latency.estimate(now);
    seat.lastSentTick=game.tick;
    seat.client.send(packet);
  }
  // This subscriber is never a seat. It cannot submit input, trigger the
  // waiting -> playing transition, change a controller or keep a room alive.
  function observe(events) {
    observer?.send(timing.report(snapshot(game,status,null,undefined,events)));
  }
  function watch(client) {
    if (restricted) return {error:'forbidden'};
    if (observer || status==='ended') return {error:'seatBusy'};
    observer=client;
    client.send({type:'welcome',mode,seat:null,role:'spectator',hz:TICK_RATE});
    observe(journal.restore(game,TICK_RATE));
    return {leave(){ if (observer===client) observer=undefined; }};
  }
  function broadcast() {
    const events = journal.drain(game);
    for (const seat of seats) send(seat,events);
    observe(events);
  }

  // Only the admission layer selects a private slot. Resumes always look up
  // the existing reservation, even across halftime and controller handoffs.
  function available(seat,now) {
    return !seat.client && (!seat.token || seat.expires<=now);
  }
  function reservation(index,now=performance.now()) {
    const seat=seats[index];
    if (seat.client) return null;
    return available(seat,now) ? 0 : Math.ceil(seat.expires-now);
  }
  function join(client,token,slot) {
    const now = performance.now();
    const seat = token!==undefined ?
      seats.find(s=>!s.client && s.token===token && s.expires>now) :
      seats.find((s,i)=>(slot===undefined || slot===i) && available(s,now));
    if (!seat || status==='ended') return {error:token!==undefined ? 'invalidToken' : 'full'};
    if (status==='playing') game.setController(seat.id,'human');
    Object.assign(seat,{client,token:randomUUID(),expires:Infinity,ack:0,latest:0,queue:[],held:null,latency:createLatency()});
    client.send({type:'welcome',mode,seat:seat.id,token:seat.token,hz:TICK_RATE,...(restricted && {fairPlay:true})});
    if (status==='waiting' && seats.every(s=>s.client)) {
      status='playing';
      deadline=now+tickMs;
      timing.start(now);
      broadcast();
    } else {
      send(seat,journal.restore(game,TICK_RATE));
    }
    return {
      input(packet) {
        if (packet.type==='pong') {
          seat.latency.echo(packet.id,performance.now());
          return true;
        }
        return status!=='playing' || receive(game,seat,packet);
      },
      leave() {
        if (seat.client!==client) return;
        seat.client=null;
        seat.queue=[];
        seat.held=null;
        seat.expires=performance.now()+reserveMs;
        if (status==='playing') game.setController(seat.id,'bot');
      },
    };
  }

  // Bound catch-up per event loop turn. Never increase dt or tie the room
  // clock to the number of clients, the snapshot cadence or incoming traffic.
  function advance(now) {
    if (status!=='playing') return;
    for (let i=0; i<5 && now>=deadline; i++) {
      const began=performance.now();
      const commands = {}, views = {};
      for (const s of seats) {
        if (!s.client) continue;
        const {input,viewTick}=consume(s,now,game.tick);
        commands[s.id]=input;
        views[s.id]=shotTick(game.tick,viewTick,s.latency.estimate(now));
      }
      game.step(commands,views);
      deadline+=tickMs;
      if (game.state.phase==='matchEnd') status='ended';
      if (status==='ended' || game.tick%snapshotTicks===0) broadcast();
      timing.finish(began);
      if (status==='ended') break;
    }
  }
  function expired(now) {
    return seats.every(s=>!s.client && (status==='ended' || !s.token || now>=s.expires));
  }
  function hasActiveToken(token) {
    return seats.some(s=>s.client && s.token===token);
  }
  return {join,watch,advance,expired,reservation,hasActiveToken,get status(){ return status; }};
}
