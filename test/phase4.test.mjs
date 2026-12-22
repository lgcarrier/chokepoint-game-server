import assert from 'node:assert/strict';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {createFrimasSimulation,dist} from '../src/game.mjs';
import {createLatency,shotTick} from '../src/latency.mjs';
import {snapshot} from '../src/snapshots.mjs';
import {createReconciliation} from '../public/reconciliation.js';

const simulation=pathToFileURL(join(dist,'engine','simulation')+'/');
const {createMovementPrediction}=await import(new URL('prediction.js',simulation));
const {createFrimasWorld}=await import(new URL('frimas-world.js',simulation));

test('only server-timed, single-use challenge echoes establish recent latency',()=>{
  const clock=createLatency();
  const nonce=clock.probe(10);
  clock.echo('other',20);
  assert.equal(clock.estimate(20),undefined);
  clock.echo(nonce,110);
  clock.echo(nonce,150);
  assert.equal(clock.estimate(150),100);
  assert.equal(clock.probe(400),undefined);
  clock.echo(clock.probe(550),750);
  assert.equal(clock.estimate(750),150);
  assert.equal(clock.estimate(2800),undefined);
  const stale=clock.probe(3000);
  clock.echo(stale,4100);
  assert.equal(clock.estimate(4100),undefined);
});

test('shot times stay within measurement, interpolation and history limits',()=>{
  assert.equal(shotTick(400,394.25,90),394.25);
  assert.equal(shotTick(400,380,50),392);
  assert.equal(shotTick(400,380,500),385);
  for (const view of [undefined,null,NaN,-1,90,401,Infinity]) {
    assert.equal(shotTick(400,view,100),undefined);
  }
  assert.equal(shotTick(400,390,undefined),undefined);
});

const seat='OPS-0';
function setup() {
  const game=createFrimasSimulation({humans:[seat,'MRC-1']});
  while (game.state.phase==='freeze') game.step();
  game.step(); // Resolve spawn metadata into a live XYZ pose.
  const client=createReconciliation(createMovementPrediction(createFrimasWorld().physics));
  const getMe=state=>state.players.find(p=>p.id===seat);
  function packet(ack) {
    const wire=snapshot(game,'playing',seat,ack,{events:[],equipment:[]});
    return JSON.parse(JSON.stringify(wire));
  }
  function apply(state) { client.reconcile(state,getMe(state)); }
  apply(packet(0));
  return {game,client,apply,packet,getMe};
}

test('a delayed snapshot restores authoritative velocity and replays only unacknowledged movement',()=>{
  const {game,client,apply,packet,getMe}=setup();
  const old=packet(0);
  assert.ok(getMe(old).movement);
  assert.ok(old.players.filter(p=>p.id!==seat).every(p=>!('movement' in p)));
  const inputs=Array.from({length:12},(_,i)=>({forward:1,yaw:.1,jump:i===4,fire:i===0}));
  let delayed;
  for (const [i,input] of inputs.entries()) {
    client.predict(i+1,input);
    game.step({[seat]:input});
    if (i===5) delayed=packet(6);
  }
  const expected=getMe(packet(12));
  apply(delayed);
  const result=client.diagnostics();
  assert.equal(result.pending,6);
  assert.equal(result.replayed,6);
  assert.deepEqual(result.position,expected.position);
  assert.equal(result.correction,0);
  assert.equal(getMe(delayed).ammo.rh_45_covert.ammo,11);
  apply(old);
  apply(delayed);
  assert.deepEqual(client.diagnostics(),result);
  apply(packet(12));
  assert.equal(client.diagnostics().pending,0);
});

test('small corrections ease on screen only, large corrections snap, and a new life clears pending frames',()=>{
  const {game,client,apply,packet,getMe}=setup();
  const correction=packet(0);
  correction.tick++;
  getMe(correction).position.x+=.1;
  apply(correction);
  const target=getMe(correction).position;
  assert.deepEqual(client.diagnostics().position,target);
  const visible=client.sample(1/60).position;
  assert.ok(visible.x<target.x && visible.x>target.x-.1);
  for (let i=0;i<30;i++) client.sample(1/60);
  assert.deepEqual(client.sample(0).position,target);
  const lateStop=packet(0);
  lateStop.tick+=2;
  getMe(lateStop).position.x+=.735;
  apply(lateStop);
  assert.equal(client.diagnostics().snaps,0);
  assert.ok(client.sample(1/60).position.x<getMe(lateStop).position.x);
  const teleport=packet(0);
  teleport.tick+=3;
  getMe(teleport).position.x+=2;
  apply(teleport);
  assert.equal(client.diagnostics().snaps,1);
  assert.deepEqual(client.sample(0).position,getMe(teleport).position);
  client.predict(1,{forward:1});
  const dead=packet(0);
  getMe(dead).alive=false;
  apply(dead);
  assert.equal(client.diagnostics().pending,0);
  assert.equal(client.sample(0),undefined);
  const next=packet(0);
  next.round=game.state.round+1;
  apply(next);
  assert.deepEqual(client.diagnostics().position,getMe(next).position);
});

test('a stalled client bounds its input history and resumes only after a covering acknowledgement',()=>{
  const {client,apply,packet}=setup();
  for (let seq=1;seq<=100;seq++) client.predict(seq,{forward:1});
  assert.equal(client.sample(0),undefined);
  assert.equal(client.diagnostics().pending,0);
  apply(packet(5));
  assert.equal(client.sample(0),undefined);
  apply(packet(100));
  assert.ok(client.sample(0));
  client.reset();
  assert.equal(client.sample(0),undefined);
});
