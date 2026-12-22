// Exercise real Frimas rooms and the browser's movement reconciler against a
// virtual clock. Delaying one FIFO item models head-of-line blocking until a
// retransmission arrives. WebSocket messages are neither dropped nor reordered.
import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {dist,modes,TICK_RATE,MAX_REWIND_TICKS} from '../src/game.mjs';
import {createRoom} from '../src/room.mjs';
import {snapshotTicks} from '../src/latency.mjs';
import {createReconciliation} from '../public/reconciliation.js';

const simulation=pathToFileURL(join(dist,'engine','simulation')+'/');
const {createMovementPrediction}=await import(new URL('prediction.js',simulation));
const {createFrimasWorld}=await import(new URL('frimas-world.js',simulation));
const tickMs=1000/TICK_RATE;
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);

// Deliver between input samples at sub-tick resolution. Rounding delays to
// 60 Hz here would erase almost the entire 8 ms jitter distribution.
function transport(t,rtt) {
  const pending=[];
  let now=0;
  t.mock.method(performance,'now',()=>now);
  function link(seed,receive) {
    let tail=0;
    return (packet,stall=0)=>{
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      tail=Math.max(tail,now+rtt/2+8*(seed/0x80000000-1)+stall);
      pending.push({due:tail,data:JSON.stringify(packet),receive});
      pending.sort((a,b)=>a.due-b.due);
    };
  }
  function until(time) {
    while (pending.length && pending[0].due<=time) {
      const {due,data,receive}=pending.shift();
      now=due;
      receive(JSON.parse(data));
    }
    now=time;
  }
  return {link,until};
}

// Both players hold jump through contact. Reverse the midair release order
// so each operator must land both ways without a second jump.
function command(frame,index) {
  const jump=frame-100;
  const age=jump%90;
  const releaseEarly=Math.floor(jump/90)===index;
  const moving=frame>=10 && frame<30, duckWalk=frame>=290 && frame<330;
  return {
    forward:moving || duckWalk ? 1 : frame>=440 && frame<460 ? -1 : 0,
    ads:moving || duckWalk, fire:frame===18,
    jump:jump>=0 && jump<180 && age<55,
    crouch:duckWalk || (frame>=55 && frame<90) ||
      (jump>=0 && jump<180 && age>=6 && age<(releaseEarly ? 21 : 60)),
  };
}

function client(room,index,link,mode) {
  const id=modes.get(mode)[index];
  const prediction=createReconciliation(createMovementPrediction(createFrimasWorld().physics));
  const history=[],samples=[];
  let viewTick=0,stallNext=false;
  const up=link(123+index,packet=>assert.ok(seat.input(packet)));
  const down=link(321+index,state=>{
    if (state.probe) up({type:'pong',id:state.probe});
    if (state.phase!=='live') return;
    const me=state.players.find(p=>p.id===id);
    viewTick=state.tick-snapshotTicks;
    prediction.reconcile(state,me);
    history.push({state,me});
  });
  const seat=room.join({send(packet) {
    if (packet.type!=='state' || packet.status!=='playing') return;
    down(packet,stallNext ? 650 : 0);
    stallNext=false;
  }});
  function step(frame) {
    if (frame<1) return;
    const input=command(frame,index);
    // Delay the first run release, then exceed the 250 ms input timeout
    // while duck-walking. Finally, block only snapshots past maxPending.
    up({type:'input',seq:frame,input,viewTick},frame===30 ? 100 : frame===330 ? 400 : 0);
    if (frame===380) stallNext=true;
    prediction.predict(frame,input);
    const rendered=prediction.sample(1/TICK_RATE);
    samples.push({...prediction.diagnostics(),rendered,frame});
  }
  return {id,step,history,samples};
}

function verify({id,history,samples},rtt) {
  const byAck=(lo,hi)=>history.filter(({state})=>state.ack>=lo && state.ack<hi);
  const last=history.at(-1), final=samples.at(-1);
  assert.ok(history.length>=190); // 10 seconds at 20 Hz minus in-flight snapshots
  assert.ok(history.every(({me})=>me.human && me.alive));
  assert.ok(Math.abs(last.state.latencyMs-rtt)<25);
  assert.ok(byAck(10,30).some(({me})=>me.speed>6 && me.aiming));
  assert.ok(byAck(30,55).some(({me})=>me.speed===0 && !me.aiming));
  assert.ok(byAck(55,90).some(({me})=>me.crouching));
  assert.ok(byAck(90,100).some(({me})=>!me.crouching));
  const shots=history.flatMap(({state})=>state.events
    .filter(e=>e.type==='shot' && e.player===id).map(e=>state.tick-e.rewindTick));
  assert.equal(shots.length,1);
  assert.ok(shots[0]>0 && shots[0]<=MAX_REWIND_TICKS+snapshotTicks);

  const landings=[];
  for (let i=1;i<history.length;i++) {
    const prev=history[i-1],cur=history[i];
    assert.equal(cur.state.tick-prev.state.tick,snapshotTicks);
    assert.ok(cur.state.ack>=prev.state.ack);
    if (cur.me.onGround && !prev.me.onGround) landings.push(cur.me.crouching);
  }
  assert.deepEqual(landings,id==='OPS-0' ? [false,true] : [true,false]);
  for (const start of [100,190]) {
    const air=byAck(start,start+40).filter(({me})=>!me.onGround);
    assert.ok(air.some(({me})=>me.crouching));
    assert.equal(air.at(-1).me.crouching,landings[(start-100)/90]);
  }
  // No neutral packet has arrived yet, so these controls expired on the host.
  const blocked=byAck(325,330);
  assert.ok(blocked.some(({me})=>me.aiming && me.crouching && me.speed>0));
  assert.ok(blocked.some(({me})=>!me.aiming && !me.crouching && me.speed===0));
  const maxPending=Math.max(...samples.map(s=>s.pending));
  assert.equal(maxPending,32);
  const paused=samples.filter(s=>!s.rendered);
  // At high RTT either stall can fill the pending queue. Both must recover.
  assert.ok(paused.some(s=>s.frame>380));
  assert.ok(paused.every(s=>s.frame>330 && s.frame<440));
  assert.ok(samples[379].rendered);
  assert.ok(byAck(440,460).some(({me})=>me.speed>5));
  assert.ok(last.state.ack>=460 && last.me.speed===0 && !last.me.crouching && last.me.onGround);
  assert.ok(final.replayed>0 && final.reconciliations>0);
  assert.ok(distance(final.position,last.me.position)<.02);
  assert.ok(distance(final.rendered.position,last.me.position)<.02);
  assert.ok(final.maxCorrection>0 && final.maxCorrection<=.75);
  assert.equal(final.snaps,0);
  return {id,rttMs:Math.round(last.state.latencyMs),maxCorrectionCm:Math.round(final.maxCorrection*100),
    maxPending,pausedTicks:paused.length,snaps:final.snaps};
}

function run(t,mode,rtt) {
  const {link,until}=transport(t,rtt);
  const room=createRoom(mode,{fairPlay:mode==='versus'});
  const pair=[0,1].map(index=>client(room,index,link,mode));
  const costs=[];
  let frame=0;
  for (let tick=1;frame<=600;tick++) {
    assert.ok(tick<1100,'both clients must enter the live round');
    until((tick-.5)*tickMs);
    for (const c of pair) c.step(frame);
    until((tick+.01)*tickMs);
    const begin=process.hrtime.bigint();
    room.advance(performance.now());
    if (frame) costs.push(Number(process.hrtime.bigint()-begin)/1e6);
    if (pair.every(c=>c.history.length)) frame++;
  }
  const clients=pair.map(c=>verify(c,rtt));
  // Compare the same tick across both views. A fair-play opponent may be hidden.
  const common=Math.min(...pair.map(c=>c.history.length));
  let hidden=0;
  for (let i=0;i<common;i++) {
    const [a,b]=pair.map(c=>c.history[i].state);
    assert.equal(a.tick,b.tick);
    assert.deepEqual(a.score,b.score);
    assert.equal(a.serverHz,TICK_RATE);
    assert.equal(b.serverHz,TICK_RATE);
    for (const {id} of pair) {
      const left=a.players.find(p=>p.id===id), right=b.players.find(p=>p.id===id);
      if (left.hidden || right.hidden) {
        assert.equal(mode,'versus');
        const remote=left.hidden ? left : right;
        assert.ok(!('position' in remote || 'crouching' in remote));
        hidden++;
        continue;
      }
      assert.deepEqual(left.position,right.position);
      assert.equal(left.crouching,right.crouching);
      assert.equal(left.onGround,right.onGround);
    }
  }
  if (mode==='versus') assert.ok(hidden>0);
  // Wall-clock diagnostics include snapshot serialization. Never use time
  // spent by a concurrently loaded CI runner as a deterministic assertion.
  const p99=costs.sort((a,b)=>a-b)[Math.ceil(costs.length*.99)-1];
  t.diagnostic(JSON.stringify({clients,p99AdvanceMs:+p99.toFixed(3),ticks:costs.length}));
}

for (const rtt of [50,100,200]) {
  test('co-op holds, jumps and recovery at '+rtt+' ms RTT with ±8 ms jitter and FIFO stalls',
    t=>run(t,'coop',rtt));
  test('fair play prediction with filtered opponents at '+rtt+' ms RTT and FIFO stalls',
    t=>run(t,'versus',rtt));
}
