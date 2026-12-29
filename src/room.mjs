import {supportsMission} from './missions.mjs';
import { randomUUID } from 'node:crypto';
import { createFrimasSimulation, TICK_RATE, MAX_REWIND_TICKS, modes, seed } from './game.mjs';
import { createLatency, shotTick, snapshotTicks } from './latency.mjs';
import { createJournal, snapshot } from './snapshots.mjs';
import { operatorRoster } from './operators.mjs';

const tickMs = 1000/TICK_RATE;
const inputLifetimeMs = 250;
const inputLifetimeTicks = Math.ceil(inputLifetimeMs*TICK_RATE/1000);
const maxPreparationMs=30_000;

// Only examine the snapshot this recipient is entitled to see. In particular,
// never let a hidden enemy purchase invalidate a fair-play client's readiness.
function roundAssets(packet,id,match) {
  const local=packet.players.find(p=>p.id===id);
  const held=packet.players.filter(p=>!p.hidden).map(p=>[p.id,p.team,p.weapon,!!p.silenced,p.spectatorItems]);
  return JSON.stringify([match,packet.round,held,packet.teamDropItems,local.inventory,local.grenades,!!local.hasDefusalKit,
    packet.objective.carrier===id,!!packet.objective.dropped]);
}

// Consume at most one new command per tick. A short queue preserves press /
// release edges during bursts. Superseded movement never builds up indefinitely.
const transaction=input=>input.buy || input.refund || input.radio || input.drop || input.weapon;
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
  const {buy,fillReserve,refund,radio,drop,weapon,...input} = next.input;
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

export function validFormat(value) {
  const size=n=>Number.isInteger(n) && n>=1 && n<=5;
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===3 && ['ops','mrc','bots'].every(k=>Object.hasOwn(value,k)) &&
    size(value.ops) && size(value.mrc) && typeof value.bots==='boolean';
}

// Slot numbers are stable invitation addresses. Actor IDs are numbered
// within each team, including when the host chooses the smaller side.
function customRoster(hostTeam,sizes) {
  const ids=[];
  for (let i=0;i<Math.max(sizes.OPS,sizes.MRC);i++) {
    for (const team of [hostTeam,otherTeam(hostTeam)]) if (i<sizes[team]) ids.push(team+'-'+i);
  }
  return ids;
}

export function createRoom(mode,{mapId='frontenac',variant='defusal',lobby,reserveMs=lobby?.format ? 90_000 : 30_000,fairPlay=false,onOpenSlot}={}) {
  if (!supportsMission(mapId,variant)) throw RangeError('Invalid multiplayer map');
  const restricted=mode==='versus' && fairPlay===true;
  const format=lobby?.format;
  if (format!==undefined && (mode!=='versus' || !validFormat(format))) throw RangeError('Invalid match format');
  const teamSizes=format && {OPS:format.ops,MRC:format.mrc};
  const roster=format ? customRoster(lobby.team ?? 'OPS',teamSizes) : modes.get(mode);
  const seats=roster.map((id,index)=>({
    id,index,role:index===0?'host':'guest',name:'',ready:false,operators:{},
  }));
  if (lobby) {
    seats[0].name=nickname(lobby.name ?? '');
    if (!format) assignTeams(lobby.team ?? 'OPS');
  }
  let status='waiting', deadline, observer;
  // Keep the same cast across team changes, reconnects and spectators.
  // Only maps with a dedicated rescue pool use this draw. Gameplay keeps its fixed seed.
  const hostageSeed=variant==='hostage' ? Math.floor(Math.random()*0x100000000) : undefined;
  let match=1, startsAt, seconds=0;
  let waitingUntil,stepNow,expiredAssets=false;
  const covered=new Set();
  let revision=0;
  let timing,journal,game,alternate;
  resetSimulation(true);

  function assignTeams(hostTeam) {
    for (const seat of seats) {
      const team=seat.index===0 || mode==='coop' ? hostTeam : otherTeam(hostTeam);
      seat.id=team+'-'+seat.index;
    }
  }
  function resetSimulation(setup=false) {
    waitingUntil=undefined;
    expiredAssets=false;
    covered.clear();
    timing=createTiming();
    journal=createJournal();
    // Keep the full starting budget for people arriving during setup.
    // Actual bot substitutes buy at tick zero when the match starts.
    const humans=seats.filter(s=>!format || setup || s.client).map(s=>s.id);
    game=createFrimasSimulation({mapId,variant,seed,hostageSeed,humans,teamSizes,maxRewindTicks:MAX_REWIND_TICKS,onEquipment:journal.onEquipment});
    if (!game.movementState || !MAX_REWIND_TICKS) throw Error('Rebuild chokepoint-game with Phase 4 support');
    if (format && setup) for (const s of seats) if (s.index!==0) game.setController(s.id,'bot');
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
    // At halftime the actor changes sides, but its seat and reconnect
    // token don't change. A rematch always uses the opening assignment.
    const players=seats.map(s=>{
      const team=status==='playing' ? game.state.players.find(p=>p.id===s.id).team : s.id.slice(0,3);
      const choices=operatorRoster[team];
      const operator=s.operators[team] ?? choices[Number(s.id.slice(4))%choices.length];
      return {
        role:s.role,name:s.name,seat:s.id,ready:s.ready,team,operator,
        connected:!!s.client,reserveMs:reservation(s.index),...(format && {slot:s.index}),
      };
    });
    return {type:'lobby',stage,match,seconds,players,...(format && {format,revision}),
      ...(status==='ended' && {score:game.state.score})};
  }
  function cancelCountdown() {
    for (const seat of seats) seat.ready=false;
    startsAt=undefined;
    seconds=0;
  }
  function forget(seat) {
    covered.delete(seat);
    revision++;
    seat.token=undefined;
    seat.expires=0;
    seat.name='';
    seat.operators={};
    seat.ready=false;
  }
  function assignSeat(sender,packet) {
    if (!format) return false;
    const valid=slot=>Number.isInteger(slot) && slot>=0 && slot<seats.length;
    const host=sender.index===0;
    const stamped=Object.hasOwn(packet,'revision');
    if(stamped && (!Number.isSafeInteger(packet.revision) || packet.revision<0))return false;
    // Another guest may have joined, moved or reconnected between the
    // displayed roster and this request. Keep the sender in the match.
    function unavailable() {
      sender.client.send({type:'lobbyError',code:'unavailable'});
      return true;
    }
    if ('release' in packet) {
      if (Object.keys(packet).length!==(stamped?3:2) || !valid(packet.release) || packet.release===0) return false;
      const target=seats[packet.release];
      if (!host || !reservation(target.index) || (stamped && packet.revision!==revision)) return unavailable();
      // leave() already installed a bot during play. Revoke only the old
      // return credential, without touching the actor's health or gear.
      forget(target);
      if (status!=='playing') cancelCountdown();
      notify(lobbyState());
      onOpenSlot?.(target.index);
      return true;
    }
    const {move,to}=packet;
    if (Object.keys(packet).length!==(stamped?4:3) || !valid(move) || !valid(to) || move===to) return false;
    const source=seats[move], target=seats[to];
    // A host moving someone into a vacancy must not accidentally swap
    // with a newly joined player if the displayed roster has changed.
    if ((stamped && packet.revision!==revision) ||
        status!=='waiting' || !source.client || reservation(to)>0 ||
        (!host && (source!==sender || target.client || to===0))) return unavailable();

    // Keep authority, nickname, invitation channel, and resume token bound
    // to the same slot. Only the actors assigned to the slots trade places.
    cancelCountdown();
    [source.id,target.id]=[target.id,source.id];
    if(target.client)revision++; // An open target is advanced by forget().
    resetControls(source);
    resetControls(target);
    if (!target.client) {
      forget(target);
      game.setController(target.id,'bot');
      game.setController(source.id,'human');
    }
    notify(lobbyState());
    broadcast();
    if (!target.client) onOpenSlot?.(target.index);
    return true;
  }
  function configure(seat,packet) {
    if ('move' in packet || 'to' in packet || 'release' in packet) return assignSeat(seat,packet);
    if ('operator' in packet) {
      const {operator}=packet;
      if (!lobby || Object.keys(packet).length!==2 ||
          !(operatorRoster.OPS.includes(operator) || operatorRoster.MRC.includes(operator))) return false;
      // A valid click can arrive after a team change or the final ready
      // vote. Ignore it without changing either the assignment or votes.
      const team=seat.id.slice(0,3);
      if (status!=='waiting' || startsAt!==undefined || !operatorRoster[team].includes(operator) ||
          seat.operators[team]===operator) return true;
      seat.operators[team]=operator;
      if (seat.assets) seat.ready=false;
      notify(lobbyState());
      return true;
    }
    if (!lobby || Object.keys(packet).length<2 ||
        Object.keys(packet).some(k=>!['type','name','team','ready'].includes(k)) ||
        ('name' in packet && typeof packet.name!=='string') ||
        ('team' in packet && (!validTeam(packet.team) || (format && packet.team!==seat.id.slice(0,3)))) ||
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
      if (seats[0].client && seats.every(s=>s.client ? s.ready : format?.bots)) {
        seconds=3;
        startsAt=performance.now()+seconds*1000;
      }
    }
    notify(lobbyState());
    if (switchTeam) broadcast();
    return true;
  }
  function start(now) {
    const rematch=status==='ended';
    if (rematch || (format && seats.some(s=>!s.client))) {
      resetSimulation();
      // Loading the map can take several frames. Do not catch up over
      // that work and consume the new round's freeze time in a burst.
      now=Math.max(now,performance.now());
      for (const seat of seats) resetControls(seat);
      if (rematch) notify({type:'restart',match:++match});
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

  function checkAssets(seat,packet) {
    const assets=seat.assets;
    const key=roundAssets(packet,seat.id,match);
    if (assets.key!==key) {
      assets.revision++;
      assets.key=key;
      assets.ready=false;
    }
    return assets.ready;
  }
  function readyForCombat() {
    // Each round has one bounded wait, shared by the whole room. A spectator,
    // a disconnected seat, or a peer without this capability can never block it.
    if (expiredAssets) return true;
    const timeout=waitingUntil!==undefined && stepNow>=waitingUntil;
    for (const seat of seats) {
      if (!seat.client || !seat.assets || covered.has(seat)) continue;
      // Normal broadcasts update the revision throughout the freeze. If all
      // clients acknowledged, recheck any changes since the last broadcast,
      // including a purchase in the very step that would start combat.
      if (!seat.assets.ready || !checkAssets(seat,snapshot(game,status,seat.id,seat.ack,
          {events:[],equipment:[]},restricted,true))) {
        if (timeout) {
          covered.add(seat);
          expiredAssets=true;
          continue;
        }
        waitingUntil ??= stepNow+maxPreparationMs;
        return false;
      }
    }
    waitingUntil=undefined;
    return !expiredAssets;
  }
  function notifyCoverage(seat) {
    seat.client?.send({type:'assetTimeout',round:game.state.round});
  }
  function send(seat,events) {
    if (!seat.client || covered.has(seat)) return;
    const packet=timing.report(snapshot(game,status,seat.id,seat.ack,events,restricted,!!seat.assets));
    if (status==='playing' && packet.phase==='freeze' && seat.assets) {
      if (!checkAssets(seat,packet)) packet.assetRevision=seat.assets.revision;
      if (waitingUntil!==undefined) packet.preparing=true;
    }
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
    client.send({type:'welcome',mode,mapId,...(variant==='hostage' && {variant}),seat:null,role:'spectator',hz:TICK_RATE,...(format && {format,slot:null})});
    if (lobby) client.send(lobbyState());
    observe(journal.restore(game,TICK_RATE));
    return {leave(){ if (observer===client) observer=undefined; }};
  }
  function broadcast() {
    const events = journal.drain(game);
    if (lobby && events.events.some(e=>e.type==='sideswap')) notify(lobbyState());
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
    const seat=seats.find(s=>(slot===s.index || (!format && slot===undefined)) &&
      (token!==undefined ? !s.client && s.token===token && s.expires>now : available(s,now)));
    if (!seat || (!lobby && status==='ended')) return {error:token!==undefined ? 'invalidToken' : 'full'};
    if (!covered.has(seat) && (status==='playing' || (format && status==='waiting'))) game.setController(seat.id,'human');
    // A player filling an empty slot must get their own ready vote before
    // the countdown can finish. Existing players keep their votes.
    if (format && startsAt!==undefined) {
      startsAt=undefined;
      seconds=0;
    }
    resetControls(seat);
    if (!token && seat.index!==0) {
      seat.name='';
      seat.operators={};
    }
    revision++;
    Object.assign(seat,{client,token:randomUUID(),expires:Infinity,ready:false,assets:null});
    client.send({type:'welcome',mode,mapId,...(variant==='hostage' && {variant}),seat:seat.id,roundAssets:true,...(lobby && {role:seat.role}),token:seat.token,hz:TICK_RATE,
      ...(format && {format,slot:seat.index}),...(restricted && {fairPlay:true})});
    if (lobby) notify(lobbyState());
    if (covered.has(seat)) notifyCoverage(seat);
    else if (!lobby && status==='waiting' && seats.every(s=>s.client)) start(now);
    else if (format && status==='waiting') broadcast();
    // A bot-controlled seat cannot be reactivated after matchEnd. The
    // rematch lobby supplies the score until the fresh game is created.
    else if (status!=='ended' || !restricted || game.state.players.find(p=>p.id===seat.id).human)
      send(seat,journal.restore(game,TICK_RATE));
    function detach(voluntary) {
      if (seat.client!==client) return;
      seat.client=null;
      seat.queue=[];
      seat.held=null;
      seat.heldTicks=0;
      if (voluntary) forget(seat);
      else {
        revision++;
        seat.expires=performance.now()+reserveMs;
      }
      if (status==='playing' || (format && status==='waiting')) game.setController(seat.id,'bot');
      if (lobby) {
        cancelCountdown();
        notify(lobbyState());
        if (format && status==='waiting') broadcast();
      }
    }
    return {
      input(packet) {
        if (seat.client!==client) return false;
        if (packet.type==='leave') {
          // The session owns exactly one seat. A late transport close
          // must never reserve this seat again or release its replacement.
          if (Object.keys(packet).length!==1) return false;
          detach(true);
          client.send({type:'closed',reason:'left'});
          client.close();
          return true;
        }
        if (packet.type==='lobby') return configure(seat,packet);
        if (packet.type==='assets') {
          const {revision}=packet;
          if (Object.keys(packet).length!==2 || !Number.isSafeInteger(revision) || revision<0) return false;
          // Zero opts in once for this transport. Confirmations from a stale
          // roster or rematch are harmless and cannot release the next one.
          if (!revision) seat.assets ??= {revision:0};
          else if (seat.assets?.revision===revision) seat.assets.ready=true;
          return true;
        }
        if (packet.type==='pong') {
          seat.latency.echo(packet.id,performance.now());
          return true;
        }
        if (covered.has(seat) && packet.type==='input') return true;
        return status!=='playing' || receive(game,seat,packet,lobby);
      },
      leave() { detach(false); },
    };
  }

  // Bound catch-up per event loop turn. Never increase dt or tie the room
  // clock to the number of clients, the snapshot cadence or incoming traffic.
  function advance(now) {
    if (lobby) {
      let released=false;
      for (const seat of seats) {
        if (seat.token && available(seat,now)) {
          forget(seat);
          released=true;
        }
      }
      if (released) notify(lobbyState());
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
        if (!s.client || covered.has(s) || expiredAssets) continue;
        const {input,viewTick}=consume(s,now,game.tick);
        commands[s.id]=input;
        views[s.id]=shotTick(game.tick,viewTick,s.latency.estimate(now));
      }
      stepNow=now;
      game.step(commands,views,readyForCombat);
      if (expiredAssets) {
        if (game.state.phase==='freeze') {
          // Switch controllers between ticks. Keep the seat, invitation and
          // host Worker alive, and give the other seats a clean start.
          for (const seat of covered) {
            game.setController(seat.id,'bot');
            seat.queue=[];
            seat.held=null;
            seat.heldTicks=0;
            notifyCoverage(seat);
          }
        } else expiredAssets=false;
      }
      if (covered.size && game.state.phase==='roundEnd') {
        // Restore before next-round shopping, never during live combat.
        for (const seat of covered) if (seat.client) game.setController(seat.id,'human');
        covered.clear();
      }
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
  function hasActiveToken(token,slot) {
    return seats.some(s=>s.client && s.token===token && (slot===undefined || slot===s.index));
  }
  return {join,watch,advance,expired,reservation,hasActiveToken,get status(){ return status; }};
}
