import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {localDB} from './local-db.mjs';
import {relay} from './relay.js';

const origin='https://private-match.test';
const secret=()=>randomBytes(32).toString('base64url');
const roles=['guest4','guest1','spectator','guest9','guest2','guest7','guest8','guest5','guest3','guest6'];

function fixture(t) {
  const DB=localDB();
  t.after(()=>DB.close());
  const room=randomUUID(),key=secret();
  const items=roles.map((role,i)=>({role,invite:secret(),seq:i+1,ack:0,data:'state '+role}));
  const peers=roles.map((role,i)=>({room,role,op:'x',key:secret(),side:'peer',seq:11+i,ack:0,data:'input '+role}));
  const batch={op:'batch',room,key,items};
  async function run(packet,status=200) {
    const request=new Request(origin+'/wire',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},
      body:JSON.stringify(packet)});
    const response=await relay(request,{DB});
    assert.equal(response.status,status);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    const json=await response.json();
    if (status!==200) assert.deepEqual(json,{});
    return json;
  }
  const offer=({role,invite})=>run({op:'offer',room,key,role,invite});
  async function join(i) {
    const {role,invite}=items[i];
    await offer(items[i]);
    await run({op:'claim',room,key:peers[i].key,role,invite});
    await run(peers[i]);
  }
  return {DB,items,batch,peers,run,offer,join};
}

test('One host batch sends nine independent snapshots and a spectator view in request order',async t=>{
  const {DB,run,items,batch,peers,join}=fixture(t);
  await Promise.all(items.map((_,i)=>join(i)));
  const storage=t.mock.method(DB,'batch');
  const response=await run(batch);
  assert.equal(storage.mock.callCount(),1);
  assert.equal(storage.mock.calls[0].arguments[0].length,10);
  assert.deepEqual(response,{items:peers.map(({seq,data})=>({seq,ack:0,data,connected:true}))});
  for (const [i,peer] of peers.entries()) {
    const {seq,data}=items[i];
    assert.deepEqual(await run({...peer,ack:seq}),{seq,ack:0,data,connected:true});
  }
  // Host retries omit delivered inputs. Older snapshots cannot replace a new one.
  const updates=items.map((item,i)=>({...item,seq:100,ack:peers[i].seq,data:'next '+item.role}));
  const result=await run({...batch,items:updates});
  assert.deepEqual(result.items,peers.map(({seq},i)=>({seq,ack:items[i].seq,data:'',connected:true})));
  await run(batch);
  for (const peer of peers)
    assert.deepEqual(await run(peer),{seq:100,ack:peer.seq,data:'next '+peer.role,connected:true});
});

test('The batch requires the host key and current invitation separately for every live role',async t=>{
  const {DB,run,items,batch,peers,join,offer}=fixture(t);
  await Promise.all([join(0),join(1),join(2)]);
  const group={...batch,items:items.slice(0,3)};
  const denied={items:[null,null,null]};
  assert.deepEqual(await run({...group,key:peers[0].key}),denied);
  assert.deepEqual(await run({...group,room:randomUUID()}),denied);
  assert.equal(DB.db.prepare('SELECT sum(host_seq) AS n FROM wire').get().n,0);
  await offer({...items[0],invite:secret()});
  const oldInvite=items[0].invite;
  const wrongRole={...items[2],invite:oldInvite};
  const result=await run({...batch,items:[items[0],items[1],wrongRole,items[3]]});
  assert.deepEqual(result.items,[null,{seq:12,ack:0,data:'input guest1',connected:true},null,null]);
  assert.equal((await run(peers[1])).data,items[1].data);
  assert.equal((await run(peers[2])).data,'');
  await run(peers[0],403);
});

test('Batched updates respect expired leases and renew active and unclaimed slots independently',async t=>{
  let now=1_800_000_000_000;
  t.mock.method(Date,'now',()=>now);
  const {run,items,batch,join,offer}=fixture(t);
  const group={...batch,items:items.slice(0,3)};
  await join(0);
  now+=1000;
  await join(1);
  await offer(items[2]);
  now+=59_000;
  const {items:rows}=await run(group);
  assert.equal(rows[0],null);
  assert.equal(rows[1].connected,true);
  assert.equal(rows[2].connected,false);
  now+=60_000;
  assert.equal((await run({...batch,items:[items[2]]})).items[0],null);
  now+=50_000;
  assert.deepEqual(await run(group),{items:[null,null,null]});
});

test('Malformed or oversized batches are rejected before database access',async t=>{
  const {DB,batch,run,items}=fixture(t);
  const prepare=t.mock.method(DB,'prepare');
  for (const change of [{key:'x'},{room:'x'},{side:'peer'},{items:null},{items:[]},{items:{}},
      {items:[null]},{items:[...items,items[0]]},{items:[items[0],items[0]]},
      {items:items.slice(0,4).map(i=>({...i,data:'x'.repeat(64_000)}))}])
    await run({...batch,...change},400);
  for (const change of [{op:'offer'},{key:secret()},{room:randomUUID()},{side:'peer'},{freshOnly:false},
      {role:'guest'},{role:'guest0'},{role:'guest10'},{role:['guest2']},{role:'guest1\n'},
      {invite:undefined},{invite:batch.key},{invite:123},{invite:'x'},
      {seq:0},{seq:1.2},{seq:Number.MAX_SAFE_INTEGER+1},{ack:-1},{ack:null},
      {data:[]},{data:'é'.repeat(32_001)}])
    await run({...batch,items:[items[0],{...items[1],...change}]},400);
  assert.equal(prepare.mock.callCount(),0);
  const valid={...items[0],data:'é'.repeat(32_000)};
  assert.deepEqual(await run({...batch,items:[valid]}),{items:[null]});
});

test('A failed D1 batch rolls back all writes without returning database details',async t=>{
  const {DB,run,batch,join}=fixture(t);
  await join(0);
  await join(1);
  DB.db.exec(`CREATE TEMP TRIGGER fail_second BEFORE UPDATE ON wire WHEN OLD.role='guest1'
    BEGIN SELECT RAISE(ABORT,'private test failure'); END;`);
  await run(batch,503);
  assert.equal(DB.db.prepare('SELECT sum(host_seq) AS n FROM wire').get().n,0);
  DB.db.exec('DROP TRIGGER fail_second');
  assert.equal((await run(batch)).items[0].connected,true);
  DB.batch=async statements=>statements.map(()=>({success:false,error:'private failure'}));
  await run(batch,503);
});
