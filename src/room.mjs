import { randomUUID } from 'node:crypto';
import { createFrimasSimulation, TICK_RATE, MAX_REWIND_TICKS, modes, seed } from './game.mjs';
import { createLatency, shotTick, snapshotTicks } from './latency.mjs';
import { createJournal, snapshot } from './snapshots.mjs';

const tickMs = 1000/TICK_RATE;
const inputLifetimeMs = 250;
const inputLifetimeTicks = Math.ceil(inputLifetimeMs*TICK_RATE/1000);

// Consume at most one new command per tick. A short queue preserves press /
// release edges during bursts. Superseded movement never builds up indefinitely.
const transaction=input=>input.buy || input.drop || input.weapon;
function repeats(a,b) {
  if (transaction(a) || Object.keys(a).length!==Object.keys(b).length) return false;
  return Object.keys(a).every(key=>a[key]===b[key]);
}

// An Internet poll can deliver several frames of changing aim together.
// At capacity, discard superseded motion before a button edge, and button
// edges before one-shot inventory commands. Still keep the newest release.
const buttons=['fire','ads','secondary','reload','jump','crouch','interact','grenade'];
function trimBurst(queue,held) {
  let edge;
  for (let i=0;i<queue.length;i++) {
    const {input}=queue[i];
    if (transaction(input)) continue;
    const prior=i ? queue[i-1].input : held?.input;
    if (buttons.every(k=>(input[k] || false)===(prior?.[k] || false))) {
      queue.splice(i,1);
      return;
    }
    edge ??= i;
  }
  queue.splice(edge ?? 0,1);
}

// Sites may deliver several aim samples and a fire press in one poll.
// A pending look update can be superseded if its controls were already
// active. Keep the original aim of each press, release and transaction.
const controls=['forward','right','walk',...buttons];
function supersededAim(previous,current,next) {
  if (transaction(current) || current.interact || current.grenade ||
      (current.yaw!==undefined && next.yaw===undefined) ||
      (current.pitch!==undefined && next.pitch===undefined)) return false;
  return controls.every(k=>(current[k] || false)===(previous?.[k] || false));
}

function receive(game,seat,packet,lobby) {
  const {seq,input,viewTick} = packet;
  if (viewTick!==undefined && (!Number.isFinite(viewTick) || viewTick<0 || viewTick>seat.lastSentTick)) return false;
  if (packet.type!=='input' || !Number.isSafeInteger(seq) || seq<1 ||
      Object.keys(packet).some(k=>!['type','seq','input','viewTick'].includes(k))) return false;
  if (seq<=seat.latest) return true;
  try { game.validateInput(seat.id,input); }
  catch { return false; }
  seat.latest = seq;
  const queue=seat.queue;
  const now=performance.now();
  if (lobby) {
    while (queue.length && queue[0].until<now) queue.shift();
    // Until consume() applies a neutral step, the gun still remembers the
    // last trigger state even if the Worker was asleep past its deadline.
    const prior=queue.at(-2) ?? seat.held;
    if (queue.length && supersededAim(prior?.input,queue.at(-1).input,input)) queue.pop();
    if (queue.length>=6) trimBurst(queue,seat.held);
  } else {
    if (queue.length>=2 && repeats(queue.at(-1).input,input)) queue.pop();
    if (queue.length>=6) queue.shift();
  }
  queue.push({seq,input,viewTick,until:now+inputLifetimeMs});
  return true;
}

function consume(seat,now,tick) {
  while (seat.queue.length && seat.queue[0].until<now) seat.queue.shift();
  const next = seat.queue.shift();
  if (!next) {
    // A sleeping host can process many catch-up ticks inside one wall-clock
    // input window. Never amplify a held trigger over that whole backlog.
    if (!seat.held || seat.held.until<now || tick-seat.held.applied>inputLifetimeTicks) {
      seat.held=null;
      return {input:{}};
    }
    // Repeated automatic fire advances with the server, never reuses the
    // same old target pose when a fresh command is missing.
    seat.heldTicks++;
    const {input,viewTick,applied}=seat.held;
    return {input,viewTick:viewTick===undefined ? undefined : viewTick+(tick-applied)};
  }
  seat.ack = next.seq;
  seat.heldTicks=0;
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

const otherTeam=team=>team==='OPS' ? 'MRC' : 'OPS';
const validTeam=team=>team==='OPS' || team==='MRC';
function nickname(value) {
  const plain=value.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}_.'’ -]/gu,'').replace(/ +/g,' ').trim();
  return Array.from(plain).slice(0,18).join('').trim();
}

export function createRoom(mode,{reserveMs=30_000,fairPlay=false,lobby}={}) {
  const restricted=mode==='versus' && fairPlay===true;
  const seats=modes.get(mode).map((id,index)=>({
    id,index,role:index===0?'host':'guest',name:'',ready:false,
  }));
  if (lobby) {
    seats[0].name=nickname(lobby.name ?? '');
    assignTeams(lobby.team ?? 'OPS');
  }
  let status='waiting', deadline, observer;
  let match=1, startsAt, seconds=0;
  let timing,journal,game,alternate;
  resetSimulation();

  function assignTeams(hostTeam) {
    for (const seat of seats) {
      const team=seat.index===0 || mode==='coop' ? hostTeam : otherTeam(hostTeam);
      seat.id=team+'-'+seat.index;
    }
  }
  function resetSimulation() {
    timing=createTiming();
    journal=createJournal();
    const humans=seats.map(s=>s.id);
    game=createFrimasSimulation({seed,humans,maxRewindTicks:MAX_REWIND_TICKS,onEquipment:journal.onEquipment});
    if (!game.movementState || !MAX_REWIND_TICKS) throw Error('Rebuild chokepoint-game with Phase 4 support');
    journal.drain(game);
  }
  function resetControls(seat) {
    Object.assign(seat,{ack:0,latest:0,queue:[],held:null,heldTicks:0,latency:createLatency()});
  }
  function notify(packet) {
    for (const seat of seats) seat.client?.send(packet);
    observer?.send(packet);
  }
  function lobbyState() {
    const stage=startsAt!==undefined ? 'countdown' : status==='waiting' ? 'setup' : status;
    const players=seats.map(s=>({
      role:s.role,name:s.name,team:s.id.slice(0,3),seat:s.id,ready:s.ready,
      connected:!!s.client,reserveMs:reservation(s.index),
    }));
    return {type:'lobby',stage,match,seconds,players,...(status==='ended' && {score:game.state.score})};
  }
  function cancelCountdown() {
    for (const seat of seats) seat.ready=false;
    startsAt=undefined;
    seconds=0;
  }
  function configure(seat,packet) {
    if (!lobby || Object.keys(packet).length<2 ||
        Object.keys(packet).some(k=>!['type','name','team','ready'].includes(k)) ||
        ('name' in packet && typeof packet.name!=='string') ||
        ('team' in packet && !validTeam(packet.team)) ||
        ('ready' in packet && typeof packet.ready!=='boolean')) return false;
    // No team/role assignment supplied by a peer is trusted. Each controls
    // only their own side, with their partner determined by the room mode.
    const name=packet.name===undefined ? seat.name : nickname(packet.name);
    const switchTeam=status==='waiting' && startsAt===undefined &&
      packet.team!==undefined && packet.team!==seat.id.slice(0,3);
    const ready=status==='playing' ? seat.ready : packet.ready ?? seat.ready;
    if (name===seat.name && ready===seat.ready && !switchTeam) return true;
    seat.name=name;
    if (switchTeam) {
      cancelCountdown();
      assignTeams(mode==='versus' && seat.index===1 ? otherTeam(packet.team) : packet.team);
      // A bot already bought gear at tick zero. Switching its controller
      // would give the new human that loadout. Keep at most two untouched
      // initial rosters during setup so repeated swaps stay inexpensive.
      const previous={game,journal,timing};
      if (alternate) ({game,journal,timing}=alternate);
      else resetSimulation();
      alternate=previous;
    } else if (startsAt!==undefined && !ready) {
      cancelCountdown();
    } else if (ready!==seat.ready) {
      seat.ready=ready;
      if (seats.every(s=>s.client && s.ready)) {
        seconds=3;
        startsAt=performance.now()+seconds*1000;
      }
    }
    notify(lobbyState());
    if (switchTeam) broadcast();
    return true;
  }
  function start(now) {
    if (status==='ended') {
      resetSimulation();
      // Loading the map can take several frames. Do not catch up over
      // that work and consume the new round's freeze time in a burst.
      now=Math.max(now,performance.now());
      for (const seat of seats) resetControls(seat);
      notify({type:'restart',match:++match});
    }
    alternate=undefined;
    status='playing';
    if (lobby) {
      cancelCountdown();
      notify(lobbyState());
    }
    deadline=now+tickMs;
    timing.start(now);
    broadcast();
  }

  function send(seat,events) {
    if (!seat.client) return;
    const packet=timing.report(snapshot(game,status,seat.id,seat.ack,events,restricted));
    const now=performance.now();
    packet.probe=seat.latency.probe(now);
    packet.latencyMs=seat.latency.estimate(now);
    // The checkpoint already includes these repeated steps since ack.
    // Send this only to the owning browser, never other seats or viewers.
    // Retain the count after timeout until the next real input. Otherwise
    // the client would replay the entire hold again once the actor brakes.
    if (lobby && seat.heldTicks) packet.heldTicks=seat.heldTicks;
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
    if (observer || (!lobby && status==='ended')) return {error:'seatBusy'};
    observer=client;
    client.send({type:'welcome',mode,seat:null,role:'spectator',hz:TICK_RATE});
    if (lobby) client.send(lobbyState());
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
    if (!seat || (!lobby && status==='ended')) return {error:token!==undefined ? 'invalidToken' : 'full'};
    if (status==='playing') game.setController(seat.id,'human');
    resetControls(seat);
    if (!token && seat.index===1) seat.name='';
    Object.assign(seat,{client,token:randomUUID(),expires:Infinity});
    client.send({type:'welcome',mode,seat:seat.id,...(lobby && {role:seat.role}),token:seat.token,hz:TICK_RATE,...(restricted && {fairPlay:true})});
    if (lobby) notify(lobbyState());
    if (!lobby && status==='waiting' && seats.every(s=>s.client)) start(now);
    // A bot-controlled seat cannot be reactivated after matchEnd. The
    // rematch lobby supplies the score until the fresh game is created.
    else if (status!=='ended' || !restricted || game.state.players.find(p=>p.id===seat.id).human)
      send(seat,journal.restore(game,TICK_RATE));
    return {
      input(packet) {
        if (seat.client!==client) return false;
        if (packet.type==='lobby') return configure(seat,packet);
        if (packet.type==='pong') {
          seat.latency.echo(packet.id,performance.now());
          return true;
        }
        return status!=='playing' || receive(game,seat,packet,lobby);
      },
      leave() {
        if (seat.client!==client) return;
        seat.client=null;
        seat.queue=[];
        seat.held=null;
        seat.heldTicks=0;
        seat.expires=performance.now()+reserveMs;
        if (status==='playing') game.setController(seat.id,'bot');
        if (lobby) {
          cancelCountdown();
          notify(lobbyState());
        }
      },
    };
  }

  // Bound catch-up per event loop turn. Never increase dt or tie the room
  // clock to the number of clients, the snapshot cadence or incoming traffic.
  function advance(now) {
    if (lobby) {
      for (const seat of seats) {
        if (seat.token && available(seat,now)) {
          seat.token=undefined;
          seat.name='';
          notify(lobbyState());
        }
      }
      if (startsAt!==undefined) {
        const remaining=Math.ceil((startsAt-now)/1000);
        if (remaining<=0) start(now);
        else if (seconds!==remaining) {
          seconds=remaining;
          notify(lobbyState());
        }
      }
    }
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
      if (game.state.phase==='matchEnd') {
        status='ended';
        if (lobby) notify(lobbyState());
      }
      if (status==='ended' || game.tick%snapshotTicks===0) broadcast();
      timing.finish(began);
      if (status==='ended') break;
    }
  }
  function expired(now) {
    return seats.every(s=>!s.client && ((!lobby && status==='ended') || !s.token || now>=s.expires));
  }
  function hasActiveToken(token) {
    return seats.some(s=>s.client && s.token===token);
  }
  return {join,watch,advance,expired,reservation,hasActiveToken,get status(){ return status; }};
}
