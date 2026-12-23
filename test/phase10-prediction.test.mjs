import assert from 'node:assert/strict';
import test from 'node:test';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createFrimasSimulation,dist} from '../src/game.mjs';
import {snapshot} from '../src/snapshots.mjs';
import {createReconciliation} from '../public/reconciliation.js';
import {createRemoteMotion} from '../public/view.js';

const modules=pathToFileURL(join(dist,'engine','simulation')+'/');
const {createMovementPrediction}=await import(new URL('prediction.js',modules));
const {createFrimasWorld}=await import(new URL('frimas-world.js',modules));
const {physics}=createFrimasWorld();
const client=()=>createReconciliation(createMovementPrediction(physics));
const id='OPS-0';
const self=state=>state.players.find(p=>p.id===id);
const run={forward:1,yaw:.1};

function fixture() {
  const game=createFrimasSimulation({humans:[id,'MRC-1']});
  while (game.state.phase==='freeze') game.step();
  game.step();
  return {
    step(input){game.step({[id]:input})},
    packet(ack,heldTicks=0,latencyMs=450) {
      const packet=snapshot(game,'playing',id,ack,{events:[],equipment:[]});
      return JSON.parse(JSON.stringify({...packet,heldTicks,latencyMs}));
    },
  };
}

test('450 ms command round trips with repeated 100 ms stalls keep prediction live and bounded',t=>{
  const game=fixture(), standard=client(), relay=client();
  const apply=state=>{
    standard.reconcile(state,self(state));
    relay.reconcile(state,self(state),true);
  };
  apply(game.packet(0));
  const queued=[];
  let peak=0;
  for (let seq=1;seq<=180;seq++) {
    const input=seq<42 ? run : {};
    standard.predict(seq,input);
    relay.predict(seq,input);
    game.step(input);
    peak=Math.max(peak,relay.diagnostics().pending);
    if (seq%3===0) {
      // One delayed snapshot blocks those behind it until the burst drains.
      queued.push({due:seq+27+(seq%36===3?6:0),state:game.packet(seq)});
    }
    while (queued[0]?.due<=seq) apply(queued.shift().state);
    assert.ok(relay.sample(1/60));
  }
  assert.ok(peak>32 && peak<=39);
  assert.ok(standard.diagnostics().stalls>0);
  assert.equal(relay.diagnostics().stalls,0);
  for (const {state} of queued) apply(state);
  assert.equal(relay.diagnostics().pending,0);
  assert.deepEqual(relay.diagnostics().position,self(game.packet(180)).position);
  t.diagnostic(JSON.stringify({peak,standardStalls:standard.diagnostics().stalls,relayStalls:relay.diagnostics().stalls}));
});

test('slow path pauses after 48 commands and needs a covering ack even on a fast path again',()=>{
  const game=fixture(), relay=client();
  const update=(ack,ms)=>{
    const packet=game.packet(ack,0,ms);
    relay.reconcile(packet,self(packet),true);
  };
  update(0,1200);
  for (let seq=1;seq<=48;seq++) relay.predict(seq,run);
  assert.equal(relay.diagnostics().pending,48);
  relay.predict(49,run);
  assert.equal(relay.sample(0),undefined);
  game.step({});
  update(48,30);
  assert.equal(relay.sample(0),undefined);
  game.step({});
  update(49,30);
  assert.ok(relay.sample(0));
  assert.equal(relay.diagnostics().pendingLimit,32);
});

test('replayed motion accounts for repeated host ticks without dropping a release or stance change',t=>{
  const game=fixture(), relay=client(), standard=client();
  const start=game.packet(0);
  relay.reconcile(start,self(start),true);
  standard.reconcile(start,self(start));
  let repeated;
  for (let seq=1;seq<=22;seq++) {
    relay.predict(seq,run);
    standard.predict(seq,run);
    game.step(run);
    if (seq===12) repeated=game.packet(6,6);
  }
  const end=self(game.packet(22));
  relay.reconcile(repeated,self(repeated),true);
  standard.reconcile(repeated,self(repeated));
  const result=relay.diagnostics();
  assert.equal(result.pending,16);
  assert.equal(result.heldReplaysSkipped,6);
  assert.equal(result.replayed,10);
  assert.deepEqual(result.position,end.position);
  assert.equal(result.correction,0);
  assert.ok(standard.diagnostics().correction>.2);
  t.diagnostic(JSON.stringify({standardCorrection:standard.diagnostics().correction,relayCorrection:result.correction}));

  for (const change of [{},{...run,jump:true},{...run,crouch:true},{...run,walk:true},{...run,yaw:.3}]) {
    const c=client();
    c.reconcile(start,self(start),true);
    for (let seq=1;seq<=22;seq++) c.predict(seq,seq===9?change:run);
    c.reconcile(repeated,self(repeated),true);
    assert.equal(c.diagnostics().heldReplaysSkipped,2);
    assert.equal(c.diagnostics().pending,16);
  }
});

test('a long renderer frame predicts only the missing hold and partial ACKs never replay it twice',t=>{
  const game=fixture(), relay=client(), reference=client();
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const start=game.packet(0);
  const apply=packet=>relay.reconcile(packet,self(packet),true);
  apply(start);
  reference.reconcile(start,self(start));
  for(let seq=1;seq<=4;seq++){
    now+=1000/60;
    relay.predict(seq,run);
    reference.predict(seq,run);
  }
  // The host consumed two real inputs and repeated the hold 14 times.
  for(let i=0;i<16;i++)game.step(run);
  now+=250;
  relay.predict(5,{});
  for(let i=5;i<=18;i++)reference.predict(i,run);
  reference.predict(19,{});
  assert.deepEqual(relay.diagnostics().position,reference.diagnostics().position);
  assert.equal(relay.diagnostics().pending,5);
  assert.equal(relay.diagnostics().gapSteps,14);
  apply(game.packet(2,14));
  assert.equal(relay.diagnostics().correction,0);
  assert.equal(relay.diagnostics().pending,3);
  game.step(run);
  apply(game.packet(3,0));
  assert.equal(relay.diagnostics().pending,2);
  assert.ok(relay.diagnostics().correction<.12);
  assert.equal(relay.diagnostics().snaps,0);
  game.step({});
  const done=game.packet(5);
  apply(done);
  assert.equal(relay.diagnostics().gapSteps,0);
  assert.equal(relay.diagnostics().pending,0);
  assert.deepEqual(relay.diagnostics().position,self(done).position);
});

test('time alone cannot add a held input after reset, on the Node path, or past the simulation limit',t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const start=fixture().packet(0);
  for(const [sites,ms,expected] of [[true,350,15],[true,55,0],[true,1500,0],[false,350,0]]){
    const c=client();
    c.reconcile(start,self(start),sites);
    c.predict(1,run);
    now+=ms;
    c.predict(2,{});
    assert.equal(c.diagnostics().gapSteps,expected);
    c.reset();
    c.reconcile(start,self(start),sites);
    now+=350;
    c.predict(3,{});
    assert.equal(c.diagnostics().gapSteps,0);
  }
});

function remote() {
  const actor={}, motion=createRemoteMotion(.6);
  function receive(tick,now,overrides={}) {
    const player={human:true,alive:true,position:{x:tick,y:1,z:0},yaw:3.1,pitch:0,
      presentationEyeHeight:1.68,crouching:false,onGround:false,...overrides};
    motion.begin(tick,now);
    motion.track(actor,player);
    Object.assign(actor,player,{human:false,networkHuman:true});
  }
  receive(0,0);
  motion.draw(0);
  return {motion,actor,receive};
}

test('jittered and bunched snapshots advance a bounded remote view clock without extrapolation',t=>{
  const {motion,actor,receive}=remote();
  const jitter=[0,80,20,68,0,93,0,45];
  let last=0,next=1,still=0,peak=0,arrival=0;
  for (let frame=1;frame<=600;frame++) {
    const now=frame*1000/60;
    while (next*50+jitter[next%jitter.length]<=now) {
      arrival=Math.max(arrival,next*50+jitter[next%jitter.length]);
      receive(next*3,arrival);
      next++;
    }
    motion.draw(now);
    const step=motion.viewTick-last;
    assert.ok(Math.abs(motion.viewTick-actor.position.x)<1e-8);
    assert.ok(motion.viewTick<=(next-1)*3 && step>=0);
    assert.ok(frame-motion.viewTick<=10);
    if (frame>10 && step<.02) still++;
    peak=Math.max(peak,step);
    last=motion.viewTick;
  }
  assert.ok(peak>1 && peak<=1.40001);
  assert.ok(still<150);
  t.diagnostic(JSON.stringify({frames:600,still,peak}));
});

test('air tuck survives burst updates and filtered actors never interpolate across a reveal',()=>{
  const {motion,actor,receive}=remote();
  const tuck={position:{x:3,y:1.6,z:0},crouching:true,presentationEyeHeight:1.08,yaw:-3.1};
  receive(3,50,tuck);
  motion.draw(50);
  assert.equal(actor.position.y,1.6);
  assert.ok(Math.abs(actor.position.y+actor.presentationEyeHeight-2.68)<1e-8);
  assert.ok(Math.abs(actor.yaw)>3);
  receive(6,100,{...tuck,position:{x:6,y:1.6,z:0}});
  receive(9,100);
  motion.draw(100);
  assert.equal(actor.position.y,1);
  assert.ok(Math.abs(actor.position.y+actor.presentationEyeHeight-2.68)<1e-8);
  receive(12,150,{hidden:true,alive:false,position:null});
  motion.draw(150);
  assert.equal(actor.position,null);
  receive(15,200);
  motion.draw(200);
  assert.equal(actor.position.x,15);
  receive(42,650);
  motion.draw(650);
  assert.equal(motion.viewTick,42);
  assert.equal(actor.position.x,42);
});
