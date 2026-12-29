import assert from 'node:assert/strict';
import test from 'node:test';
import {createFrimasSimulation,modes,seed,TICK_RATE} from '../src/game.mjs';
import {createRoom} from '../src/room.mjs';
import {createJournal,snapshot} from '../src/snapshots.mjs';

const [defender,attacker]=modes.get('versus');
const row=(packet,id)=>packet.players.find(p=>p.id===id);
const present=packet=>JSON.parse(JSON.stringify(packet));

test('team cash, stowed primary, radio and private receipts follow the recipient',()=>{
  const ally='OPS-1';
  const game=createFrimasSimulation({humans:[defender,ally,attacker],seed});
  row(game.state,defender).money=4000; // Exercise primary ownership in the first freeze.
  const journal=createJournal();
  journal.drain(game);
  game.step({[defender]:{buy:'kestrel_m4',radio:'coverme'},[attacker]:{buy:'smoke_grenade',radio:'go'}});
  game.step({[defender]:{weapon:'combat_knife'}});
  let cues=journal.drain(game);
  const read=(seat,restricted=false)=>present(snapshot(game,'playing',seat,1,cues,restricted));
  const calls=packet=>packet.events.filter(e=>e.type==='radio').map(e=>e.command);
  for (const restricted of [false,true]) {
    const owner=read(defender,restricted), team=read(ally,restricted), enemy=read(attacker,restricted);
    assert.deepEqual(row(owner,defender).refundable,['kestrel_m4']);
    assert.deepEqual(row(owner,defender).refundPrices,{kestrel_m4:3100});
    assert.equal(row(team,defender).weapon,'combat_knife');
    assert.deepEqual(row(team,defender).economy,{money:900,primary:'kestrel_m4'});
    assert.ok(!row(enemy,defender).economy && !row(team,attacker).economy);
    for (const packet of [team,enemy]) {
      const teammate=row(packet,defender);
      for (const key of ['inventory','money','refundable','refundPrices']) assert.ok(!(key in teammate));
      assert.ok(!packet.events.some(e=>e.type==='buy' && e.player===defender));
    }
    assert.deepEqual(calls(team),['coverme']);
    assert.deepEqual(calls(enemy),['go']);
  }
  assert.deepEqual(calls(read(null)),[]);
  game.step({[defender]:{refund:'kestrel_m4',radio:'takepoint'}});
  cues=journal.drain(game);
  assert.deepEqual(calls(read(ally)),[]); // Sender cooldown also covers menu commands.
  assert.deepEqual(row(read(ally),defender).economy,{money:4000,primary:null});
  assert.deepEqual(row(read(defender),defender).refundable,[]);
  for (const seat of [defender,ally,attacker,null]) {
    assert.equal(read(seat).events.some(e=>e.type==='refund'),seat===defender);
  }
});

test('versus sight follows actual Frimas cover and hides stale equipment on loss of contact',()=>{
  const game=createFrimasSimulation({humans:[defender,attacker],seed});
  const seat=id=>present(snapshot(game,'playing',id,7,{events:[],equipment:[]},true));
  const enemy=row(game.state,attacker),spawn=enemy.position;
  assert.equal(game.state.objective.carrier,attacker);
  const initial=seat(defender);
  assert.equal(initial.players.length,10);
  assert.deepEqual(row(initial,attacker),{id:attacker,team:'MRC',alive:true,human:true,
    hidden:true,kills:0,deaths:0,points:0});
  assert.equal(initial.objective.carrier,null);
  assert.equal(seat(attacker).objective.carrier,attacker);
  assert.ok(row(initial,defender).movement);
  const me=row(game.state,defender);
  enemy.position={x:me.position.x,y:me.position.y,z:me.position.z+3};
  enemy.weapon='kestrel_m4';
  enemy.ammo.kestrel_m4={ammo:18,reserve:90,silenced:true};
  const contact=seat(defender), seen=row(contact,attacker);
  assert.deepEqual(seen.position,enemy.position);
  assert.equal(seen.silenced,true);
  assert.ok(Number.isInteger(seen.operatorRow));
  assert.equal(seen.operatorRow,enemy.operatorRow);
  assert.ok(!('operatorRow' in row(initial,attacker)));
  for (const key of ['movement','ammo','inventory','money','health','canBuy','observation'])
    assert.ok(!(key in seen));
  assert.equal(contact.objective.carrier,attacker);
  enemy.weapon='volk_9x19';
  assert.ok(!('silenced' in row(seat(defender),attacker)));
  enemy.position=spawn;
  assert.deepEqual(row(seat(defender),attacker),row(initial,attacker));
  assert.ok(!('hidden' in enemy));
});

test('a Frimas smoke cloud conceals and then reveals a player and dropped C4',()=>{
  const journal=createJournal();
  const game=createFrimasSimulation({humans:[defender,attacker],seed,onEquipment:journal.onEquipment});
  const me=row(game.state,defender), foe=row(game.state,attacker);
  game.step({[defender]:{buy:'smoke_grenade'}});
  for (let i=0;i<10*TICK_RATE && game.state.phase!=='live';i++) game.step();
  assert.equal(game.state.phase,'live');
  // Isolate smoke from gunfire and bot movement in the spawn courtyard.
  for (const p of game.state.players) if (!p.human) {
    p.alive=false;
    p.health=0;
  }
  foe.position={x:me.position.x,y:me.position.y,z:me.position.z+3};
  game.step({[attacker]:{drop:'bomb'}});
  const read=()=>snapshot(game,'playing',defender,1,journal.drain(game),true);
  const clear=read();
  assert.ok(clear.objective.dropped && row(clear,attacker).position);
  for (let i=0;i<3*TICK_RATE;i++)
    game.step({[defender]:{pitch:-1.5,yaw:0,...(i<30 && {grenade:'smoke_grenade'})}});
  const obscured=read();
  assert.ok(obscured.equipment.some(e=>e.name==='detonate' && e.type==='smoke_grenade'));
  assert.ok(row(obscured,attacker).alive && row(obscured,attacker).hidden);
  assert.ok(game.state.objective.dropped);
  assert.equal(obscured.objective.dropped,null);
  for (let i=0;i<22*TICK_RATE;i++) game.step();
  const revealed=read();
  assert.ok(revealed.equipment.some(e=>e.name==='smokeEnd'));
  assert.ok(revealed.objective.dropped && row(revealed,attacker).position);
});

function scene() {
  const hidden={x:36.891,y:8.45,z:44.2}, visible={x:12,y:5,z:8};
  const actors=[defender,'OPS-1',attacker,'MRC-4'].map(id=>({
    id,team:id.slice(0,3),human:id===defender || id===attacker,alive:true,
    weapon:'pistol',ammo:{pistol:{ammo:4}},position:id.startsWith('OPS') ? visible : hidden,
  }));
  const objective={kind:'defusal',planted:false,carrier:attacker,kits:[hidden,visible],
    actor:attacker,action:'plant',plantTarget:{position:hidden},stance:'kneeling',progress:1,required:3};
  const game={
    state:{players:actors,objective,drops:[{owner:attacker,item:'pistol',position:hidden},
      {owner:attacker,item:'rifle',position:visible}]},
    eyeHeight:()=>1.68,movementState:()=>({}),canBuy:()=>false,
    canSee:(eye,id)=>eye==='OPS-1' && id===attacker,
    canSeePoint:(eye,point)=>eye==='OPS-1' || point===visible,
  };
  const journal={events:[
    {type:'shot',player:attacker,origin:hidden,direction:visible,target:defender},
    {type:'damage',player:defender,attacker,position:visible},
    {type:'shot',player:defender,target:attacker,distance:18,contact:'hit'},
    {type:'damage',player:attacker,attacker:defender,position:hidden},
    {type:'plantStarted',player:attacker,position:hidden,site:'A'},
    {type:'bombDropped',player:attacker,position:hidden},
    {type:'weaponDropped',player:attacker,position:hidden},
    {type:'death',player:'OPS-1',attacker,weapon:'pistol'},
  ],equipment:[
    {name:'pin',ownerId:attacker,position:hidden},
    {name:'throw',ownerId:attacker,position:hidden,velocity:visible},
    {name:'bounce',ownerId:attacker,position:hidden},
    {name:'detonate',ownerId:attacker,position:visible,type:'smoke_grenade'},
  ]};
  const read=(seat=defender,restricted=true)=>present(snapshot(game,'playing',seat,1,journal,restricted));
  return {game,objective,journal,hidden,visible,read};
}

test('objective coordinates, event copies, caches and drop ownership respect the recipient',()=>{
  const {game,objective,journal,hidden,visible,read}=scene();
  const original=read(defender,false);
  const packet=read();
  assert.ok(!JSON.stringify(packet).includes(String(hidden.x)));
  assert.equal(packet.objective.actor,null);
  assert.equal(packet.objective.plantTarget,null);
  assert.equal(packet.objective.progress,0);
  assert.deepEqual(packet.objective.kits,[visible]);
  assert.deepEqual(packet.drops,[{item:'rifle',owner:null,position:visible}]);
  assert.deepEqual(packet.events.map(e=>e.type),['damage','shot','death']);
  assert.equal(packet.events[0].attacker,null);
  assert.deepEqual(packet.events[1],{type:'shot',player:defender,target:null});
  assert.deepEqual(packet.equipment.map(e=>e.name),['detonate']);
  assert.equal(row(packet,defender).canBuy,false);
  assert.ok(packet.players.every(p=>p.id===defender || !('canBuy' in p)));
  assert.deepEqual(read(attacker).objective.plantTarget,{position:hidden});
  assert.deepEqual(read(defender,false),original);
  assert.throws(()=>read(null),/assigned player/);

  Object.assign(objective,{carrier:null,actor:null,planted:true,fuse:28,
    position:hidden,placement:{position:hidden},site:'A'});
  journal.events.push({type:'planted',time:2,player:attacker,site:'A',position:hidden});
  const remote=read();
  assert.ok(!JSON.stringify(remote).includes(String(hidden.x)));
  assert.deepEqual(remote.events.at(-1),{type:'planted',time:2});
  assert.equal(remote.objective.site,null);
  assert.equal(remote.objective.fuse,28);
  assert.equal(read(attacker).objective.site,'A');
  game.canSeePoint=()=>true;
  assert.deepEqual(read().objective.placement,{position:hidden});
  Object.assign(objective,{actor:defender,action:'defuse',required:5,progress:2});
  const unseenDefuse=read(attacker).objective;
  assert.equal(unseenDefuse.actor,null);
  assert.equal(unseenDefuse.required,null);
  assert.equal(unseenDefuse.progress,0);
  assert.equal(read().objective.progress,2);
});

test('eliminated players only inherit surviving teammate vision until respawn',()=>{
  const {game,read}=scene();
  const me=row(game.state,defender), ally=row(game.state,'OPS-1');
  assert.equal(row(read(),attacker).hidden,true);
  me.alive=false;
  assert.ok(row(read(),attacker).position);
  assert.ok(row(read(),ally.id).observation);
  assert.ok(!row(read(),attacker).observation);
  ally.alive=false;
  assert.equal(row(read(),attacker).hidden,true);
  ally.alive=me.alive=true;
  assert.equal(row(read(),attacker).hidden,true);
  assert.ok(!row(read(),ally.id).observation);
  for (const p of game.state.players) p.team=p.team==='OPS' ? 'MRC' : 'OPS';
  assert.equal(row(read(),attacker).hidden,true);
});

test('fair play is host policy for versus only and denies unrestricted viewers',()=>{
  for (const [mode,fairPlay,restricted] of [['versus',true,true],['versus',false,false],['coop',true,false]]) {
    const room=createRoom(mode,{fairPlay});
    const frames=[];
    room.join({send:packet=>frames.push(present(packet))});
    const watch=room.watch({send(){}});
    if (restricted) assert.equal(watch.error,'forbidden');
    else assert.ok(watch.leave);
    room.join({send(){}});
    assert.equal(!!frames[0].fairPlay,restricted);
    for (const packet of frames.slice(1)) {
      assert.equal(!!packet.fairPlay,restricted);
      assert.equal(packet.players.some(p=>p.hidden),restricted);
    }
  }
});

test('room timing includes synchronous client sends and expires old samples',t=>{
  let now=0,sendCost=2;
  t.mock.method(performance,'now',()=>now);
  const room=createRoom('versus',{fairPlay:true});
  let latest;
  const client={send(packet) {
    if (packet.type==='state' && packet.tick>0) {
      latest=packet;
      now+=sendCost;
    }
  }};
  room.join(client);
  room.join(client);
  for (let tick=1;tick<=190;tick++) {
    now=(tick+.01)*1000/TICK_RATE;
    room.advance(now);
    if (tick===33) {
      assert.equal(latest.stepP99Ms,4);
      sendCost=.5;
    }
  }
  assert.equal(latest.serverHz,60);
  assert.equal(latest.stepP99Ms,1);
});

test('Rescue markers stay with OPS and hidden civilians do not disclose the escort to Mercs',()=>{
  const game=createFrimasSimulation({mapId:'sugar-shack',variant:'hostage',humans:[defender,attacker]});
  const [h]=game.state.objective.hostages;
  Object.assign(h,{fear:'panic',fearLeader:defender,actor:defender,progress:.3});
  const journal={events:[{type:'hostageDamage',id:h.id,attacker:defender}],equipment:[]};
  const host={...game,canSee:()=>false,canSeePoint:()=>false,hostageTarget:()=>h};
  const ops=snapshot(host,'playing',defender,1,journal,true);
  const mrc=snapshot(host,'playing',attacker,1,journal,true);
  assert.equal(ops.objective.target,h.id);
  assert.equal(ops.objective.hostages[0].fear,'panic');
  assert.equal(mrc.objective.target,undefined);
  assert.deepEqual(mrc.objective.hostages[0],{id:h.id,skin:h.skin,position:null,rescued:false,hidden:true});
  assert.equal(mrc.events.length,0);
  host.canSee=(eye,id)=>id===h.id;
  const visible=snapshot(host,'playing',attacker,1,journal,true);
  assert.deepEqual(visible.objective.hostages[0].position,h.position);
  assert.equal(visible.objective.hostages[0].fearLeader,null);
  assert.equal(visible.objective.hostages[0].actor,null);
  assert.equal(visible.events[0].attacker,undefined);
  assert.equal(h.fearLeader,defender);
});
