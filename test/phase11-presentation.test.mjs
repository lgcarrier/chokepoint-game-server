import assert from 'node:assert/strict';
import test from 'node:test';
import {createRemoteMotion,createSnapshotRoster} from '../public/view.js';

const ids=players=>players.map(p=>p.id);
function lineup(ops,mrc) {
  return ['OPS','MRC'].flatMap(team=>Array.from({length:team==='OPS'?ops:mrc},(_,i)=>({
    id:team+'-'+i,team,human:i===0,alive:true,weapon:'rh_45_covert',magazine:12,
    position:{x:i,y:0,z:team==='OPS'?3:-3},onGround:true,yaw:0,pitch:0,presentationEyeHeight:1.65,
  })));
}
function fixture() {
  // As in the native spectator, meshes and sight tests keep actor references
  // from the initial 5v5, including those omitted by the first snapshot.
  const native=lineup(5,5);
  const state={players:native};
  const remote=createRemoteMotion(.5);
  const names=new Map([['OPS-0','Flocon'],['MRC-0','Boréal']]);
  const view=createSnapshotRoster(state,remote,id=>names.get(id));
  return {...view,native,state,remote,names};
}

test('all 25 formats project only the host roster into the scene, observer and tactical radar',()=>{
  for(let ops=1;ops<=5;ops++) for(let mrc=1;mrc<=5;mrc++) {
    const {native,state,roster,radarState,sync}=fixture();
    const players=lineup(ops,mrc);
    const expected=ids(players);
    sync({tick:0,players},'OPS-0',0,true);
    assert.deepEqual(ids(state.players),expected);
    assert.deepEqual([...roster.keys()],expected);
    assert.deepEqual(ids(native.filter(p=>p.position)),expected);
    assert.deepEqual(ids(native.filter(p=>p.alive)),expected);
    assert.deepEqual(ids(radarState.players),expected);
    assert.deepEqual(ids(radarState.players.filter(p=>p.human)),['OPS-0','MRC-0']);
    assert.ok(state.players.every(p=>!p.human));
    for(const actor of native) {
      if (roster.has(actor.id)) assert.equal(roster.get(actor.id),actor);
      else assert.equal(actor.weapon,null);
    }
  }
});

test('side swaps, death, bot substitution and return preserve IDs, labels and renderer references',()=>{
  const {state,roster,radarState,names,sync}=fixture();
  const players=lineup(1,3);
  sync({tick:0,players},null,0,true);
  const target=roster.get('MRC-0');
  assert.equal(target.name,'Boréal');
  const before=state.players;
  for(const p of players) p.team=p.team==='OPS'?'MRC':'OPS';
  players[1].human=false;
  players[0].alive=false;
  sync({tick:3,players},null,50,true);
  assert.equal(state.players,before);
  assert.equal(target,roster.get('MRC-0'));
  assert.equal(target.team,'OPS');
  assert.equal(target.name,'MRC-0');
  assert.equal(target.networkHuman,false);
  assert.deepEqual(ids(state.players.filter(p=>p.alive)),['MRC-0','MRC-1','MRC-2']);
  assert.equal(radarState.players[1].human,false);
  assert.ok(roster.get('OPS-0').position,'a confirmed elimination still has a death pose');
  players[1].human=true;
  names.set(target.id,'Nouvel ami');
  sync({tick:6,players},null,100,false);
  assert.equal(target.name,'Nouvel ami');
  assert.equal(target.networkHuman,true);
  assert.equal(radarState.players[1].human,true);
});

test('operator frames use the nearer visible pose and respect immediate stance and equipment switches',()=>{
  const {remote,roster,sync}=fixture();
  function packet(tick,row,overrides={}) {
    const players=lineup(1,1);
    players[0].operatorRow=tick;
    Object.assign(players[1],{operatorRow:row,crouching:false},overrides);
    if (row===undefined) delete players[1].operatorRow;
    sync({tick,players},'OPS-0',tick*1000/60,tick===0);
    return players[1];
  }
  packet(0,0);
  remote.draw(0);
  const target=roster.get('MRC-0');
  const next=packet(3,1);
  remote.draw(20);
  assert.equal(target.operatorRow,0);
  assert.equal(next.operatorRow,1,'snapshot remains immutable');
  assert.equal(roster.get('OPS-0').operatorRow,3,'local seat bypasses interpolation');
  remote.draw(25);
  assert.equal(target.operatorRow,1,'tie uses the newer sample');
  remote.draw(50);
  packet(6,2);
  packet(9,3);
  remote.draw(51);
  assert.equal(target.operatorRow,1,'a burst cannot replace the last displayed source');
  remote.draw(150);
  assert.equal(target.operatorRow,3);
  packet(12,4,{crouching:true});
  remote.draw(151);
  assert.equal(target.operatorRow,4);
  remote.draw(200);
  packet(15,5,{crouching:true,weapon:'kestrel_m4'});
  remote.draw(201);
  assert.equal(target.operatorRow,5);
  remote.draw(250);
  packet(18,6,{crouching:true,weapon:'kestrel_m4',silenced:true});
  remote.draw(251);
  assert.equal(target.operatorRow,6);
  remote.draw(300);
  packet(21,undefined,{crouching:true,weapon:'kestrel_m4',silenced:true});
  remote.draw(301);
  assert.equal(target.operatorRow,undefined,'no stale row if absent from the host');
  packet(24,7);
  remote.draw(400);
  assert.equal(target.operatorRow,7);
  packet(27,undefined,{hidden:true});
  remote.draw(401);
  assert.equal(target.operatorRow,undefined);
  packet(30,8);
  remote.draw(451);
  assert.equal(target.operatorRow,8,'reveal starts without the old pose');
});

test('a late interpolation frame cannot restore a removed or restricted pose',()=>{
  const {native,remote,roster,radarState,sync}=fixture();
  sync({tick:0,players:lineup(5,5)},'OPS-0',0,true);
  sync({tick:3,players:lineup(5,5)},'OPS-0',50,false);
  const players=lineup(1,1);
  sync({tick:6,players},'OPS-0',100,false);
  sync({tick:9,players},'OPS-0',150,false);
  players[1]={id:'MRC-0',team:'MRC',human:true,alive:true,hidden:true};
  sync({tick:12,players},'OPS-0',200,false);
  remote.draw(234);
  assert.equal(roster.size,2);
  assert.equal(radarState.players[1].position,null);
  assert.deepEqual(ids(native.filter(p=>p.position)),['OPS-0']);
  assert.deepEqual(ids(native.filter(p=>p.alive)),['OPS-0']);
  const reveal=lineup(1,1);
  reveal[1].position.x=27;
  sync({tick:15,players:reveal},'OPS-0',250,false);
  remote.draw(251);
  assert.equal(roster.get('MRC-0').position.x,27);
});

test('unknown and duplicate IDs cannot partially replace the previous roster',()=>{
  const {state,sync}=fixture();
  const players=lineup(1,1);
  sync({tick:0,players},null,0,true);
  for (const invalid of [[],[players[0],players[0]],[players[0],{id:'MRC-5'}]]) {
    assert.throws(()=>sync({tick:3,players:invalid},null,50,false),/Unexpected match roster/);
    assert.deepEqual(ids(state.players),ids(players));
    assert.ok(state.players.every(p=>p.position && p.alive));
  }
});
