// Accelerated single-room Frimas soak. This exercises the real room and JSON
// protocol without WebSocket framing, TLS, routing, rendering or wall-time waits.
// node tools/soak.mjs [--mode both|coop|versus] [--seconds 1800]
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {mock} from 'node:test';
import {parseArgs} from 'node:util';
import {gameBuild,modes,TICK_RATE} from '../src/game.mjs';
import {createRoom} from '../src/room.mjs';
import {snapshotTicks} from '../src/latency.mjs';

const {values}=parseArgs({options:{
  seconds:{type:'string',default:'1800'},mode:{type:'string',default:'both'},
}});
const seconds=Number(values.seconds);
assert.ok(Number.isSafeInteger(seconds) && seconds>=12 && seconds<=86400,'Use --seconds 12 to 86400');
assert.ok(values.mode==='both' || modes.has(values.mode),'Use --mode both, coop or versus');
const tickMs=1000/TICK_RATE;
const round=n=>+n.toFixed(3);
const elapsedMs=start=>Number(process.hrtime.bigint()-start)/1e6;
let now=0;

function stats(samples) {
  samples.sort((a,b)=>a-b);
  const q=f=>round(samples[Math.ceil(f*samples.length)-1]);
  return {p50:q(.5),p95:q(.95),p99:q(.99),max:q(1),overBudget:samples.filter(v=>v>tickMs).length};
}

function openRoom(mode,report) {
  const room=createRoom(mode,{fairPlay:report.fairPlay});
  const clients=modes.get(mode).map((id,index)=>{
    const queue=[],traffic=report.seats[index];
    let token,seat,state,me,seq,ack,lastPurchase;
    function send(packet) {
      const data=JSON.stringify(packet);
      traffic.downBytes+=Buffer.byteLength(data);
      queue.push(data);
    }
    function receive() {
      while (queue.length) {
        const packet=JSON.parse(queue.shift());
        if (packet.type==='welcome') {
          assert.equal(packet.seat,id);
          assert.ok(packet.token && packet.token!==token,'Expected a fresh reconnect credential');
          token=packet.token;
          continue;
        }
        assert.equal(packet.type,'state');
        assert.ok(packet.tick>=(state?.tick??0));
        assert.ok(packet.ack>=ack && packet.ack<=seq);
        ack=packet.ack;
        state=packet;
        me=state.players.find(p=>p.id===id);
        assert.ok(me.human && Number.isFinite(me.position.y));
        assert.equal(state.players.length,10);
        if (state.status==='playing') assert.equal(!!state.fairPlay,report.fairPlay);
        traffic.snapshots++;
      }
    }
    function connect() {
      seq=ack=0;
      seat=room.join({send},token,index);
      assert.ok(!seat.error,'Seat recovery failed');
      receive();
      assert.ok(room.hasActiveToken(token));
    }
    function disconnect() {
      seat.leave();
      seat=undefined;
      assert.ok(!room.hasActiveToken(token));
      assert.ok(room.reservation(index,now)>0);
    }
    function input(packet) {
      const wire=JSON.stringify(packet);
      traffic.upBytes+=Buffer.byteLength(wire);
      assert.ok(seat.input(JSON.parse(wire)),mode+' '+id+' input rejected at tick '+state.tick);
    }
    function step(tick) {
      if (!seat) return;
      if (state.probe) {
        input({type:'pong',id:state.probe});
        state.probe=undefined;
      }
      if (!me.alive) return;
      const phase=(tick+index*90)%360;
      // Like the browser after a rejoin, normalize a bot's equivalent yaw
      // into the legal input range before handing its view back to a human.
      if (Math.abs(me.yaw)>Math.PI) traffic.wrappedHeadings++;
      const controls={
        yaw:Math.atan2(Math.sin(me.yaw),Math.cos(me.yaw)),pitch:0,
        forward:phase<50 ? 1 : phase<100 ? -1 : 0,right:0,
        walk:false,jump:phase===110,crouch:phase>=116 && phase<164,interact:false,
        ads:phase>=180 && phase<240,fire:phase%40===0,reload:phase===300,secondary:false,
      };
      if (state.phase==='freeze' && state.round!==lastPurchase) {
        controls.buy='autobuy';
        lastPurchase=state.round;
      }
      input({type:'input',seq:++seq,input:controls,viewTick:Math.max(0,state.tick-snapshotTicks)});
    }
    return {connect,disconnect,step,receive,get state(){return state;}};
  });
  for (const c of clients) c.connect();
  for (const c of clients) c.receive();
  assert.equal(room.status,'playing');
  report.matchesStarted++;
  return {room,clients};
}

function soak(mode) {
  const start=process.hrtime.bigint();
  const report={mode,fairPlay:mode==='versus',seconds,ticks:seconds*TICK_RATE,
    matchesStarted:0,matchesFinished:0,rounds:0,disconnects:0,botTakeovers:0,resumes:0,
    seats:modes.get(mode).map(id=>({id,snapshots:0,upBytes:0,downBytes:0,wrappedHeadings:0}))};
  const costs=[],turns=[];
  let active,tick=0,lastRound=0,offline,returnAt,observed=false;
  for (let i=0;i<report.ticks;i++) {
    if (!active) {
      now=tick=lastRound=0;
      active=openRoom(mode,report);
    }
    const {room,clients}=active;
    // Alternate seats. A healthy peer must see a bot during the three-second
    // outage. Joining the same seat checks credential rotation and ownership.
    if (i%(60*TICK_RATE)===8*TICK_RATE && i+4*TICK_RATE<=report.ticks) {
      offline=report.disconnects++%2;
      clients[offline].disconnect();
      observed=false;
      returnAt=i+3*TICK_RATE;
    }
    if (offline!==undefined && i===returnAt) {
      assert.ok(observed,'Missing bot takeover');
      clients[offline].connect();
      report.resumes++;
      offline=undefined;
    }
    now=(++tick+.01)*tickMs;
    const begin=process.hrtime.bigint();
    for (const c of clients) c.step(tick);
    const beforeAdvance=process.hrtime.bigint();
    room.advance(now);
    costs.push(elapsedMs(beforeAdvance));
    turns.push(elapsedMs(begin));
    // Deserialize and verify on the client side outside both server timers.
    for (const c of clients) c.receive();
    const state=clients[offline===0 ? 1 : 0].state;
    assert.ok(tick-state.tick>=0 && tick-state.tick<snapshotTicks,'Simulation clock drift');
    if (state.round!==lastRound) {
      report.rounds++;
      lastRound=state.round;
    }
    if (offline!==undefined && !observed &&
        state.players.some(p=>p.id===report.seats[offline].id && !p.human)) {
      observed=true;
      report.botTakeovers++;
    }
    if (room.status==='ended') {
      report.matchesFinished++;
      active=undefined;
      offline=undefined;
    }
    if ((i+1)%(300*TICK_RATE)===0) console.log(mode,(i+1)/TICK_RATE,'simulated seconds');
  }
  assert.ok(report.resumes>0 && report.botTakeovers>=report.resumes);
  for (const peer of report.seats) {
    assert.ok(peer.upBytes>0 && peer.downBytes>0);
    peer.upBytesPerSecond=Math.round(peer.upBytes/seconds);
    peer.downBytesPerSecond=Math.round(peer.downBytes/seconds);
  }
  return {...report,wallSeconds:round(elapsedMs(start)/1000),advanceMs:stats(costs),turnMs:stats(turns)};
}

const result={build:gameBuild,node:process.version,tickRate:TICK_RATE,budgetMs:round(tickMs),runs:[]};
// Freeze the protocol clock between ticks. Independent monotonic timers above
// include serialization and sends in advanceMs, plus input handling in turnMs.
const clock=mock.method(performance,'now',()=>now);
try {
  for (const mode of values.mode==='both' ? modes.keys() : [values.mode]) {
    const run=soak(mode);
    result.runs.push(run);
    console.log(JSON.stringify(run));
  }
} finally { clock.mock.restore(); }
const dir=new URL('../output/',import.meta.url);
await mkdir(dir,{recursive:true});
await writeFile(new URL('soak-'+values.mode+'-'+seconds+'.json',dir),JSON.stringify(result,null,2)+'\n');
if (result.runs.some(run=>run.turnMs.p99>=tickMs)) {
  throw Error('The 99th percentile exceeded the fixed-step budget');
}
