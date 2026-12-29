import test from 'node:test';
import assert from 'node:assert/strict';
import {createRoom} from '../src/room.mjs';
import {createFrimasSimulation,seed} from '../src/game.mjs';
import {snapshot} from '../src/snapshots.mjs';
import {createRoundPreparation} from '../public/view.js';
import {packStates, unpackStates} from '../sites-browser/codec.js';

function fixture(t,{fairPlay=false,mode='versus'}={}) {
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const room=createRoom(mode,{fairPlay});
  function join(token) {
    const peer={};
    const session=room.join({send(p){peer[p.type]=structuredClone(p);}},token);
    assert.equal(session.error,undefined);
    assert.equal(peer.welcome.roundAssets,true);
    return Object.assign(peer,session,{
      confirm(revision=peer.state.assetRevision) {
        return session.input({type:'assets',revision});
      },
    });
  }
  function advance(ticks) {
    for(let i=0;i<ticks;i++) room.advance(now+=1000/60);
  }
  const host=join(),guest=join();
  return {host,guest,room,join,advance};
}

test('freeze readiness is per-seat, codec-safe, and superseded by new purchases',t=>{
  const {host,guest,room,advance}=fixture(t);
  assert.equal(host.confirm(-1),false);
  assert.equal(host.input({type:'assets',revision:0,seat:'MRC-1'}),false);
  assert(host.confirm(0) && guest.confirm(0));
  const spectator={};
  room.watch({send(p){spectator[p.type]=p;}});
  advance(6);
  assert.equal(spectator.state.assetRevision,undefined);
  const {assetRevision}=host.state;
  assert(assetRevision>0);
  const rows=[[1,2,host.state]];
  assert.deepEqual(unpackStates(JSON.parse(JSON.stringify(packStates(rows)))),JSON.parse(JSON.stringify(rows)));
  assert(guest.confirm());
  advance(370);
  assert(host.state.preparing && guest.state.preparing);
  assert.equal(guest.state.assetRevision,undefined);
  const {elapsed,roundElapsed,freezeRemaining}=host.state;
  assert(host.input({type:'input',seq:1,input:{buy:'smoke_grenade'}}));
  advance(20);
  assert(host.state.assetRevision>assetRevision);
  assert(host.confirm(assetRevision)); // delayed response from the old kit
  assert(host.confirm(0)); // repeated capability must not reset the deadline
  advance(6);
  assert.equal(host.state.phase,'freeze');
  assert.equal(host.state.elapsed,elapsed);
  assert.equal(host.state.roundElapsed,roundElapsed);
  assert.equal(host.state.freezeRemaining,freezeRemaining);
  assert.equal(host.state.ack,1);
  assert(host.confirm());
  advance(6);
  assert.equal(host.state.phase,'live');
  assert.equal(guest.state.phase,'live');
  assert.equal(host.state.tick,guest.state.tick);
  assert.equal(host.state.assetRevision,undefined);
  assert(host.confirm(0));
  advance(12);
  assert(host.state.elapsed>elapsed);
});

test('timed out seats keep the connection under bot control and retry next round',t=>{
  const {host,guest,advance,room}=fixture(t,{fairPlay:true});
  assert(host.confirm(0) && guest.confirm(0));
  advance(12);
  assert(host.confirm());
  assert(host.state.players.find(p=>p.id===guest.welcome.seat).hidden);
  assert(host.state.players.every(p=>p.team==='OPS' || !p.spectatorItems));
  assert(guest.state.players.some(p=>p.team==='MRC' && p.spectatorItems?.includes('c4')));
  assert(guest.input({type:'input',seq:1,input:{buy:'smoke_grenade'}}));
  advance(18);
  assert.equal(host.state.assetRevision,undefined,'hidden equipment must not change the other revision');
  assert(!guest.assetTimeout);
  advance(60*34);
  assert.equal(host.state.phase,'freeze');
  advance(130);
  assert.equal(host.state.phase,'live');
  assert.equal(host.state.players.find(p=>p.id===guest.welcome.seat).human,false);
  assert.deepEqual(guest.assetTimeout,{type:'assetTimeout',round:1});
  assert.equal(room.reservation(1),null);
  assert(guest.input({type:'input',seq:2,input:{forward:1,fire:true}}));
  for(let i=0;i<10000 && host.state.round===1;i+=6) advance(6);
  assert.equal(host.state.round,2);
  assert.equal(guest.state.round,2);
  assert(guest.state.players.find(p=>p.id===guest.welcome.seat).human);
  assert(guest.state.assetRevision>1);
  assert(host.confirm() && guest.confirm());
  advance(365);
  assert.equal(guest.state.phase,'live');
  assert.equal(guest.state.ack,1);
});

test('only living teammates supply spectator art during the freeze, including late purchases',t=>{
  const {host,guest,advance}=fixture(t,{mode:'coop',fairPlay:true});
  assert(host.confirm(0));
  advance(12);
  const ally=()=>host.state.players.find(p=>p.id===guest.welcome.seat);
  assert(!host.state.players.find(p=>p.id===host.welcome.seat).spectatorItems);
  assert(guest.state.players.every(p=>!p.spectatorItems),'legacy peers receive no hints');
  assert.deepEqual(ally().spectatorItems.toSorted(),['combat_knife','defuse','rh_45_covert']);
  for(const key of ['observation','inventory','ammo','grenades','refundable']) assert(!(key in ally()));
  const revision=host.state.assetRevision;
  assert(host.confirm());
  advance(6);
  assert.equal(host.state.assetRevision,undefined);
  assert(ally().spectatorItems.includes('rh_45_covert'));
  assert(guest.input({type:'input',seq:1,input:{buy:'smoke_grenade'}}));
  advance(6);
  assert.equal(ally().weapon,'rh_45_covert');
  assert(ally().spectatorItems.includes('smoke_grenade'));
  assert(host.state.assetRevision>revision);
  assert(host.confirm(revision));
  advance(360);
  assert.equal(host.state.phase,'freeze');
  assert(host.confirm());
  advance(6);
  assert.equal(host.state.phase,'live');
  assert(host.state.players.every(p=>!p.spectatorItems));
});

test('freeze pickups expose unique art IDs only for the current team, even behind cover',()=>{
  const humans=['OPS-0','OPS-1','MRC-1'];
  const game=createFrimasSimulation({humans,seed});
  const player=id=>game.state.players.find(p=>p.id===id);
  for (const id of humans) player(id).money=16000;
  game.step({'OPS-0':{buy:'apex_338'},'OPS-1':{buy:'falcon_50'},'MRC-1':{buy:'kz_47'}});
  game.step({'OPS-0':{buy:'kestrel_m4'},'OPS-1':{buy:'kron_p28'},'MRC-1':{buy:'bauer_recon'}});
  const {drops}=game.state;
  drops.push({...drops[0]},{...drops[0],owner:null,item:'rh_sub5'},{...drops[0],owner:'unknown',item:'bauer_s9'});
  const hidden={...game,canSeePoint:()=>false};
  const read=(seat,prepare=true,status='playing')=>snapshot(hidden,status,seat,1,
    {events:[],equipment:[]},!!player(seat)?.human,prepare);
  const own=read('OPS-0');
  assert.deepEqual(own.drops,[]);
  assert.deepEqual(own.teamDropItems,['apex_338','falcon_50','rh_45_covert']);
  assert.deepEqual(read('OPS-1').teamDropItems,own.teamDropItems);
  assert.deepEqual(read('MRC-1').teamDropItems,['kz_47']);
  for (const packet of [read(null),read('OPS-2'),read('OPS-0',false),read('OPS-0',true,'waiting')])
    assert(!('teamDropItems' in packet));
  player('OPS-1').alive=false;
  assert.deepEqual(read('OPS-0').teamDropItems,['apex_338']);
  assert(!('teamDropItems' in read('OPS-1')));
  player('OPS-1').alive=true;
  player('OPS-1').team='MRC';
  player('MRC-1').team='OPS';
  assert.deepEqual(read('OPS-0').teamDropItems,['apex_338','kz_47']);
  game.state.phase='live';
  assert(!('teamDropItems' in read('OPS-0')));
});

test('a detached seat releases the barrier and legacy guests have no vote',t=>{
  const {host,guest,advance}=fixture(t);
  assert(guest.confirm(0));
  advance(380);
  assert.equal(host.state.phase,'freeze');
  assert.equal(host.state.assetRevision,undefined);
  guest.leave();
  advance(9);
  assert.equal(host.state.phase,'live');
});

test('a stale, failed, or still-undrawn revision cannot be acknowledged',async()=>{
  const pending=[],sent=[];
  const gate=createRoundPreparation(()=>new Promise(ok=>pending.push(ok)),p=>sent.push(p));
  const show=id=>{
    const snapshot={round:2,status:'playing',phase:'freeze',assetRevision:id};
    gate.update(snapshot);
    gate.drew(snapshot,performance.now());
  };
  show(2);show(2);show(3);
  assert.equal(pending.length,2);
  pending[0](true);
  await new Promise(resolve=>setImmediate(resolve));
  show(3);
  assert.equal(sent.length,0);
  pending[1](true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent.length,0);
  show(3);show(3);
  assert.deepEqual(sent,[{type:'assets',revision:3}]);
  show(4);
  pending[2](false);
  await new Promise(resolve=>setImmediate(resolve));
  show(4);
  assert.equal(sent.length,1);
});
