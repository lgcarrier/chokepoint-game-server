import { randomUUID } from 'node:crypto';
import { createFrimasSimulation, TICK_RATE, modes, seed } from './game.mjs';
import { createJournal, snapshot } from './snapshots.mjs';

const tickMs = 1000/TICK_RATE;
const reserveMs = 30_000;
const inputLifetimeMs = 250;

// Consume at most one new command per tick. A short queue preserves press /
// release edges during bursts. Superseded movement never builds up indefinitely.
function receive(game,seat,packet) {
  const {seq,input} = packet;
  if (packet.type!=='input' || !Number.isSafeInteger(seq) || seq<1 ||
      Object.keys(packet).some(k=>!['type','seq','input'].includes(k))) return false;
  if (seq<=seat.latest) return true;
  try { game.validateInput(seat.id,input); }
  catch { return false; }
  seat.latest = seq;
  if (seat.queue.length>=6) seat.queue.shift();
  seat.queue.push({seq,input,until:performance.now()+inputLifetimeMs});
  return true;
}

function consume(seat,now) {
  while (seat.queue.length && seat.queue[0].until<now) seat.queue.shift();
  const next = seat.queue.shift();
  if (!next) return seat.held?.until>=now ? seat.held.input : {};
  seat.ack = next.seq;
  // Only repeat continuous controls. Transactions must be explicit.
  const {buy,drop,weapon,...input} = next.input;
  seat.held = {input,until:next.until};
  return next.input;
}

export function createRoom(mode) {
  const journal = createJournal();
  const humans = modes.get(mode);
  const game = createFrimasSimulation({seed,humans,onEquipment:journal.onEquipment});
  if (!game.validateInput || !game.eyeHeight) throw Error('Rebuild chokepoint-game with Phase 3 support');
  const seats = humans.map(id=>({id}));
  let status='waiting', deadline;
  journal.drain(game);

  function send(seat,events) {
    if (!seat.client) return;
    seat.client.send(snapshot(game,status,seat.id,seat.ack,events));
  }
  function broadcast() {
    const events = journal.drain(game);
    for (const seat of seats) send(seat,events);
  }

  function join(client,token) {
    const now = performance.now();
    const seat = token!==undefined ?
      seats.find(s=>!s.client && s.token===token && s.expires>now) :
      seats.find(s=>!s.client && (!s.token || s.expires<=now));
    if (!seat || status==='ended') return {error:token!==undefined ? 'invalidToken' : 'full'};
    if (status==='playing') game.setController(seat.id,'human');
    Object.assign(seat,{client,token:randomUUID(),expires:Infinity,ack:0,latest:0,queue:[],held:null});
    client.send({type:'welcome',mode,seat:seat.id,token:seat.token,hz:TICK_RATE});
    if (status==='waiting' && seats.every(s=>s.client)) {
      status='playing';
      deadline=now+tickMs;
      broadcast();
    } else {
      send(seat,journal.restore(game,TICK_RATE));
    }
    return {
      input:packet=>status!=='playing' || receive(game,seat,packet),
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
      const commands = {};
      for (const s of seats) if (s.client) commands[s.id]=consume(s,now);
      game.step(commands);
      deadline+=tickMs;
      if (game.state.phase==='matchEnd') {
        status='ended';
        broadcast();
        break;
      }
      if (game.tick%3===0) broadcast();
    }
  }
  function expired(now) {
    return seats.every(s=>!s.client && (status==='ended' || !s.token || now>=s.expires));
  }
  return {join,advance,expired};
}
