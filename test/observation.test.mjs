import assert from 'node:assert/strict';
import test from 'node:test';
import {snapshot} from '../src/snapshots.mjs';

const loadoutFields=['health','armor','helmet','hasDefusalKit','inventory','ammo','money','grenades','blindedUntil','aiming','silencerUntil'];

function fixture() {
  const players=['OPS','MRC'].flatMap(team=>Array.from({length:5},(_,i)=>({
    id:team+'-'+i,team,human:i<2,alive:i>0 && i!==3,
    weapon:'pistol',health:i===3 ? 0 : i*10,armor:20+i,helmet:i===1,hasDefusalKit:team==='OPS' && i===2,
    inventory:['pistol','knife'],ammo:{pistol:{ammo:7+i,reserve:21}},money:100*i,
    aiming:i===1,silencerUntil:i===2 ? 3.25 : 0,
    grenades:{frag_grenade:i%2},blindedUntil:2+i,cpBlindRemaining:i,privateBrain:{target:'hidden'},
  })));
  const game={
    tick:12,state:{players,drops:[],phase:'live',round:1},
    eyeHeight:()=>1.6,movementState:id=>({id,vel:{x:1,y:0,z:0}}),
  };
  function packet(seat,status='playing') {
    const state=snapshot(game,status,seat,7,{events:[],equipment:[]});
    return JSON.parse(JSON.stringify(state)).players;
  }
  return {game,players,packet};
}

test('eliminated humans get only current team loadouts, including eliminated allies',()=>{
  const {players,packet}=fixture();
  for (const team of ['OPS','MRC']) {
    const self=team+'-0';
    const received=packet(self);
    assert.equal(received.filter(p=>p.observation).length,4);
    for (const actor of players) {
      const row=received.find(p=>p.id===actor.id);
      assert.ok(!('privateBrain' in row));
      if (actor.id===self) {
        for (const field of [...loadoutFields,'cpBlindRemaining']) assert.deepEqual(row[field],actor[field]);
        assert.equal(row.movement.id,self);
        assert.ok(!('observation' in row));
        continue;
      }
      for (const field of [...loadoutFields,'cpBlindRemaining','movement']) assert.ok(!(field in row));
      if (actor.team===team) {
        assert.deepEqual(row.observation,Object.fromEntries(loadoutFields.map(key=>[key,actor[key]])));
      } else assert.ok(!('observation' in row));
    }
  }
  // Building one recipient's snapshot must never annotate the shared roster.
  assert.ok(players.every(p=>!('observation' in p)));
});

test('no observer grants for living players, bots, unknown seats or inactive rooms',()=>{
  const {packet}=fixture();
  for (const [seat,status] of [['OPS-1'],['MRC-1'],['OPS-3'],['unknown'],['OPS-0','waiting'],['OPS-0','ended']]) {
    for (const row of packet(seat,status)) {
      assert.ok(!('observation' in row));
      if (row.id!==seat) assert.ok(!('aiming' in row || 'silencerUntil' in row));
    }
  }
});

test('side swaps, respawns and controller changes take effect on the next snapshot',()=>{
  const {game,players,packet}=fixture();
  const me=players[0];
  const observations=()=>packet(me.id).filter(p=>p.observation);
  assert.equal(observations().length,4);
  for (const actor of players) actor.team=actor.team==='OPS' ? 'MRC' : 'OPS';
  assert.deepEqual(observations().map(p=>p.team),['MRC','MRC','MRC','MRC']);
  // Changing partners must also invalidate any previous team membership.
  players[1].team='OPS';
  players[6].team='MRC';
  assert.deepEqual(observations().map(p=>p.id),['OPS-2','OPS-3','OPS-4','MRC-1']);
  me.human=false;
  assert.equal(observations().length,0);
  me.human=true;
  assert.equal(observations().length,4);
  game.state.round++;
  game.state.phase='freeze';
  me.alive=true;
  assert.equal(observations().length,0);
});

test('only an explicit viewer receives both teams without a personal snapshot or private events',()=>{
  const {game,players,packet}=fixture();
  const journal={events:[
    {type:'buy',player:'OPS-1'},{type:'damage',player:'OPS-1',attacker:null},{type:'death',player:'OPS-1'},
  ],equipment:[]};
  game.movementState=()=>assert.fail('viewers have no movement state');
  const state=snapshot(game,'playing',null,42,journal);
  assert.ok(!('ack' in state));
  assert.deepEqual(state.events.map(e=>e.type),['death']);
  for (const [i,row] of state.players.entries()) {
    for (const key of [...loadoutFields,'movement','privateBrain','cpBlindRemaining']) assert.ok(!(key in row));
    assert.deepEqual(row.observation,Object.fromEntries(loadoutFields.map(key=>[key,players[i][key]])));
  }
  assert.ok(packet(undefined).every(p=>!('observation' in p)));
});
