import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createPrivateRooms} from '../src/private.mjs';
import {Channel} from './bridge.js';
import {packStates,unpackStates} from './codec.js';

const ROWS=64;
const json=value=>JSON.parse(JSON.stringify(value));
async function pair(t,legacy=false){
  const id=randomUUID(),info={room:randomUUID(),role:'guest1',
    invite:randomBytes(32).toString('base64url'),allowDirect:false};
  const host=new Channel(info,'host',()=>{});
  const guest=new Channel(info,'peer',()=>{});
  t.after(()=>{host.stop();guest.stop()});
  host.id=guest.peerId=id;
  async function admit(from,to,packet){
    from.send(id,packet);
    const seq=++from.seq,list=from.batch(seq);
    if(legacy)list[0][3]&=~ROWS;
    await to.apply({seq,ack:from.read},list);
  }
  await admit(guest,host,{type:'join',invite:info.invite});
  await admit(host,guest,{type:'welcome',token:randomUUID()});
  assert.equal(!!(host.features & ROWS),!legacy);
  assert.equal(!!(guest.features & ROWS),!legacy);
  return {id,host,guest};
}

const sample={type:'state',tick:20,status:'playing',ack:34,phase:'live',events:[],equipment:[],
  objective:{carrier:null,planted:true,fuse:29.882,custom:false},
  players:[
    {id:'OPS-0',alive:true,position:{x:Math.PI,y:0,z:-1.25},crouching:true,muzzleUntil:undefined,
      movement:{jumpHeld:true,duckTime:0.31},ammo:{weapon:{ammo:3}},unknown:{future:1}},
    {id:'OPS-1',alive:true,observation:{money:800,grenades:{flare:0},ammo:{}}},
    {id:'MRC-2',hidden:true,alive:true,kills:1,deaths:0},
  ]};

test('rows preserve redaction, observations, precision, extensions and cues after a lost frame',async t=>{
  const {id,host,guest}=await pair(t);
  const before=structuredClone(sample);
  const seq=++host.seq;
  await host.seal(seq,[[seq,id,sample]],true,true); // Never delivered.
  const batch=[[seq,id,{type:'cues',events:[{type:'shot'}],equipment:[{name:'bounce'}]}],
    [seq+1,id,{...sample,tick:23}]];
  const wire=await host.seal(seq+1,batch,true,true);
  assert.deepEqual(await guest.open(wire,seq+1),json(batch));
  assert.deepEqual(sample,before);
  guest.features&=~ROWS;
  await assert.rejects(guest.open(wire,seq+1),/Unexpected snapshot rows/);
  const control=[...batch,[seq+1,id,{type:'welcome',token:randomUUID()}]];
  assert.deepEqual(await guest.open(await host.seal(seq+1,control,true),seq+1),json(control));
  const legacy=await pair(t,true);
  assert.deepEqual(await legacy.guest.open(await legacy.host.seal(seq,batch,true),seq),json(batch));
});

test('reject malformed, unnegotiated, oversized and reverse-direction rows',async t=>{
  const {id,host,guest}=await pair(t);
  const seq=++host.seq;
  const batch=[[seq,id,sample]],packed=packStates(batch);
  for(const row of [[-1,null],[2**52,null],[1,null],[1,{type:'state'},'state'],[1,null,'state',false]]){
    assert.throws(()=>unpackStates([[seq,id,row]]),/Invalid snapshot row/);
  }
  const forged=await guest.seal(seq,packed);
  await assert.rejects(host.open(forged,seq),/Unexpected snapshot rows/);
  // The encoded body fits, but restoring field names crosses the original cap.
  const large=Array(100).fill(packed[0]);
  assert.ok(JSON.stringify(large).length<45000);
  assert.ok(JSON.stringify(unpackStates(large)).length>45000);
  await assert.rejects(guest.open(await host.seal(seq,large),seq),/Batch too large/);
});

test('5v5 Frimas reduces encrypted payloads on both paths without changing a single seat view',async t=>{
  const {host,guest,id}=await pair(t);
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const rooms=createPrivateRooms({allowLobby:true});
  function join(packet){
    const peer={};
    const session=rooms.connect({send(p){peer[p.type]=p},close(){}},packet);
    assert.equal(session.error,undefined);
    return Object.assign(peer,session);
  }
  const owner=join({type:'create',mode:'versus',lobby:true,format:{ops:5,mrc:5,bots:false}});
  const {room,invites}=owner.welcome;
  const roster=[owner,...invites.map(({slot,invite})=>join({type:'join',room,slot,invite}))];
  for(const p of roster)assert.ok(p.input({type:'lobby',ready:true}));
  for(let i=0;i<190;i++)rooms.advance(now+=50);
  assert.equal(owner.state.phase,'live');
  assert.equal(owner.state.players.filter(p=>p.human).length,10);
  const direct=[0,0],relay=[0,0],features=host.features;
  let count=0;
  for(let i=0;i<40;i++){
    for(const [slot,p] of roster.entries()){
      const input={yaw:Math.sin(.03*i+slot),pitch:Math.cos(.1*i+slot)/4,
        forward:1,right:i%3===0?-1:0,fire:i%7===0,crouch:slot%4===0,jump:i%20===slot};
      assert.ok(p.input({type:'input',seq:i+1,input}));
    }
    rooms.advance(now+=50);
    for(const p of roster.slice(1)){
      const seq=++host.seq,batch=[[seq,id,p.state]];
      for(const version of [0,1]){
        host.features=version?features:features & ~ROWS;
        // Direct and Sites share one encrypted body. Compare the binary
        // payload and the same bytes encoded for the relay, excluding headers.
        const wire=await host.seal(seq,batch,true,true);
        const text=Buffer.from(wire).toString('base64url');
        direct[version]+=wire.length;
        relay[version]+=text.length;
        assert.deepEqual(await guest.open(count%2?text:wire,seq),json(batch));
      }
      count++;
    }
  }
  for(const [path,bytes] of Object.entries({direct,relay})){
    t.diagnostic(path+' encrypted bytes/frame over '+count+' views (legacy, rows) '+bytes.map(b=>Math.round(b/count)).join(', '));
    assert.ok(bytes[1]<.8*bytes[0]);
  }
});
