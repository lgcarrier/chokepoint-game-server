import test from 'node:test';
import assert from 'node:assert/strict';
import {createLatency} from '../src/latency.mjs';
import {createRoom} from '../src/room.mjs';
import {TICK_RATE,MAX_REWIND_TICKS} from '../src/game.mjs';

test('a lost probe cannot delay the next one or overwrite a newer round trip',()=>{
  const clock=createLatency();
  const first=clock.probe(0);
  assert.equal(clock.probe(499),undefined);
  const next=clock.probe(500);
  assert.ok(next && next!==first);
  clock.echo(next,950);
  clock.echo(first,970);
  clock.echo(next,990);
  assert.equal(clock.estimate(1000),450);

  // An older, valid response is still usable while its successor is in flight.
  const slow=clock.probe(1000), subsequent=clock.probe(1500);
  clock.echo(slow,1550);
  assert.equal(clock.estimate(1550),500);
  clock.echo(subsequent,1900);
  assert.equal(clock.estimate(1900),450);
  const stale=clock.probe(2000);
  clock.echo(stale,3001);
  assert.equal(clock.estimate(3901),undefined);
});

// Drive an actual Frimas room on one monotonic clock. Network time only
// enters via challenge round trips. Never supply a client RTT or shot age.
function fixture(t,mode='versus') {
  const rtt=450, replies=[];
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const room=createRoom(mode,{lobby:{},fairPlay:mode==='versus'});
  function peer(delay,token) {
    const p={history:[]};
    const session=room.join({send(packet) {
      if (packet.type==='welcome') p.welcome=packet;
      if (packet.type!=='state') return;
      if (packet.probe) replies.push({p,at:now+delay,id:packet.probe});
      p.state=JSON.parse(JSON.stringify(packet));
      p.history.push(p.state);
    }},token);
    assert.equal(session.error,undefined);
    return Object.assign(p,session);
  }
  const host=peer(0), guest=peer(rtt);
  function advance(ms=1000/TICK_RATE) {
    now+=ms;
    for (let i=0;i<replies.length;) {
      if (replies[i].at>now+1e-7) { i++; continue; }
      const [{p,id}]=replies.splice(i,1);
      p.input({type:'pong',id});
    }
    room.advance(now);
  }
  const ticks=count=>{for(let i=0;i<count;i++)advance()};
  for (const p of [host,guest]) assert.ok(p.input({type:'lobby',ready:true}));
  advance(3000);
  for (let i=0;i<600 && guest.state.phase!=='live';i++) advance();
  assert.equal(guest.state.phase,'live');
  ticks(45);
  assert.ok(Math.abs(guest.state.latencyMs-rtt)<.01);
  const seat=guest.welcome.seat;
  const self=s=>s.players.find(p=>p.id===seat);
  const shots=()=>guest.history.flatMap(s=>s.events.filter(e=>e.type==='shot' && e.player===seat));
  const input=(seq,input,viewTick)=>guest.input({type:'input',seq,input,viewTick});
  return {host,guest,input,shots,self,ticks,advance,room,sleep:ms=>{now+=ms},resume:()=>peer(rtt,guest.welcome.token)};
}

test('a 450 ms relay burst fires on the first tick with capped history and the trigger aim',t=>{
  const {guest,input,self,shots,ticks}=fixture(t);
  const before=guest.state;
  const ammo=s=>self(s).ammo[self(s).weapon].ammo;
  assert.ok(before.fairPlay);
  assert.equal(before.players.find(p=>p.id==='OPS-0').hidden,true);
  assert.equal(input(1,{fire:true},before.tick+1),false);
  assert.equal(guest.input({type:'input',seq:1,input:{fire:true},rtt:999}),false);
  // Five obsolete aim samples arrive with a tap and release. Waiting for
  // their replay would make the actual 29-tick view stale at shot time.
  for (let i=1;i<=6;i++) {
    assert.ok(input(i,{yaw:i/10,pitch:0,fire:i===6},before.tick-29-(6-i)));
  }
  assert.ok(input(7,{yaw:1.15,pitch:0,fire:false},before.tick-28));
  ticks(12);
  const [shot]=shots();
  assert.equal(shots().length,1);
  assert.equal(shot.time,before.elapsed);
  assert.equal(shot.rewindTick,before.tick-MAX_REWIND_TICKS);
  assert.ok(Math.abs(shot.direction.x-Math.sin(.6))<.02);
  assert.equal(self(guest.state).yaw,1.15);
  assert.equal(guest.state.ack,7);
  assert.equal(ammo(guest.state),ammo(before)-1);
  ticks(15);
  assert.equal(shots().length,1);
});

test('a release and second pistol tap survive a host pause past the hold deadline',t=>{
  const {guest,input,shots,ticks,sleep}=fixture(t);
  assert.ok(input(1,{yaw:.4,fire:true},guest.state.tick));
  ticks(13);
  assert.equal(shots().length,1);
  // The cooldown has cleared, but no neutral step ran during suspension.
  sleep(180);
  const view=guest.state.tick;
  assert.ok(input(2,{yaw:.4,fire:false},view));
  assert.ok(input(3,{yaw:.4,fire:true},view));
  assert.ok(input(4,{yaw:.4,fire:false},view));
  ticks(5);
  assert.equal(guest.state.ack,4);
  assert.equal(shots().length,2);
});

test('an expired trigger is discarded and a stale view cannot request historical geometry',t=>{
  const {guest,input,shots,ticks,sleep}=fixture(t);
  assert.ok(input(1,{fire:true},guest.state.tick));
  sleep(251);
  ticks(18);
  assert.equal(shots().length,0);
  assert.equal(guest.state.ack,0);
  // A new trigger omitting yaw still needs the preceding look sample.
  assert.ok(input(2,{yaw:.75},guest.state.tick));
  assert.ok(input(3,{fire:true},guest.state.tick-31));
  assert.ok(input(4,{fire:false},guest.state.tick));
  ticks(6);
  assert.equal(shots().length,1);
  assert.equal(shots()[0].rewindTick,undefined);
  assert.ok(Math.abs(shots()[0].direction.x-Math.sin(.75))<.02);
});

test('catch-up after host suspension bounds held input and reports repeats only to its owner',t=>{
  const {room,host,guest,sleep,advance,input,self,resume}=fixture(t,'coop');
  const observed=[];
  room.watch({send(packet){if (packet.type==='state') observed.push(packet)}});
  const start=guest.state.tick;
  sleep(1000);
  assert.ok(input(1,{forward:1,ads:true},start));
  // Sixty simulation ticks are now due in a single wall-clock instant.
  for (let i=0;i<12;i++) advance(0);
  const states=guest.history.filter(s=>s.tick>start);
  assert.deepEqual(states.slice(0,5).map(s=>s.heldTicks),[2,5,8,11,14]);
  assert.ok(states.length>5 && states.slice(5).every(s=>s.heldTicks===15));
  assert.ok(self(states[0]).aiming);
  assert.equal(self(states.at(-1)).aiming,false);
  assert.equal(states.at(-1).ack,1);
  assert.ok(observed.length && [...observed,...host.history].every(s=>!('heldTicks' in s)));
  assert.ok(input(2,{forward:-1},guest.state.tick));
  advance(51);
  assert.equal(guest.state.heldTicks,2);
  guest.leave();
  const restored=resume();
  assert.equal(restored.state.ack,0);
  assert.equal(restored.state.heldTicks,undefined);
  assert.equal(restored.state.latencyMs,undefined);
});
