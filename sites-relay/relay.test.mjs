import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {relay} from './relay.js';
import {localDB} from './local-db.mjs';

const origin='https://private-match.test';
const secret=()=>randomBytes(32).toString('base64url');
const headers={'Content-Type':'application/json; charset=utf-8',Origin:origin};

function fixture(t) {
  const DB=localDB();
  t.after(()=>DB.close());
  const host=secret(),peer=secret(),room=randomUUID(),invite=secret();
  const offer={room,role:'guest',op:'offer',key:host,invite};
  const claim={...offer,op:'claim',key:peer};
  const send={room,role:'guest',op:'x',key:host,side:'host',seq:1,ack:0,data:''};
  const receive={...send,key:peer,side:'peer'};
  const end={room,role:'guest',op:'end',key:host};
  async function run(body,expected=200) {
    const response=await relay(new Request(origin+'/wire',{method:'POST',headers,body:JSON.stringify(body)}),{DB});
    assert.equal(response.status,expected);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    const json=await response.json();
    if (expected!==200 || !['x','peek'].includes(body.op)) assert.deepEqual(json,{});
    return json;
  }
  return {DB,run,offer,claim,send,receive,end};
}

test('A room UUID alone cannot reserve the other role or read either stream',async t=>{
  const {DB,run,offer,claim,send,receive,end}=fixture(t);
  await run(offer);
  await run({...offer,key:secret()},403);
  await run({...offer,key:secret(),role:'spectator'},403);
  await run({...claim,invite:secret()},403);
  await run({...claim,key:offer.key},403);
  await run({...claim,room:randomUUID()},403);
  await run({...claim,role:'spectator'},403);
  assert.deepEqual(await run(send),{seq:0,ack:0,data:'',connected:false});
  await run(receive,403);
  await run(claim);
  await run({...send,key:claim.key},403);
  await run({...receive,key:offer.key},403);
  await run({...end,key:claim.key},403);
  await run({...receive,room:randomUUID()},403);
  assert.equal((await run(send)).connected,true);
  const row=DB.db.prepare('SELECT * FROM wire').get();
  for (const value of [claim.key,offer.key,offer.invite]) assert.equal(JSON.stringify(row).includes(value),false);
});

test('A single claim wins, retries preserve the original claim, and a replacement fences stale clients',async t=>{
  const {DB,run,offer,claim,send,receive,end}=fixture(t);
  await run(offer);
  const candidate={...claim,key:secret()};
  const race=await Promise.all([claim,candidate].map(body=>relay(new Request(origin+'/wire',
    {method:'POST',headers,body:JSON.stringify(body)}),{DB})));
  const statuses=race.map(r=>r.status);
  assert.deepEqual([...statuses].sort(),[200,403]);
  const won=statuses[0]===200?claim:candidate;
  const lost=won===claim?candidate:claim;
  await run(won);
  await run({...send,seq:4,data:'old snapshot'});
  await run(offer);
  await run(lost,403);
  assert.deepEqual(await run({...receive,key:won.key,data:'old input'}),{seq:4,ack:0,data:'old snapshot',connected:true});
  const next=secret();
  await run({...offer,invite:next});
  await run(won,403);
  await run({...receive,key:won.key},403);
  await run({...send,seq:5,invite:offer.invite},403);
  await run({...end,invite:offer.invite},403);
  assert.deepEqual(await run({...send,invite:next}),{seq:0,ack:0,data:'',connected:false});
  await run({...lost,invite:next});
  assert.equal((await run({...receive,key:lost.key})).data,'');
  await run({...end,invite:next});
  await run(send,403);
  await run(won,403);
});

test('Cumulative data and acknowledgements survive duplicated and reordered delivery',async t=>{
  const {run,offer,claim,send,receive}=fixture(t);
  await run(offer);
  await run(claim);
  assert.deepEqual(await run({...send,data:'a'}),{seq:0,ack:0,data:'',connected:true});
  assert.deepEqual(await run({...receive,data:'b',ack:1}),{seq:1,ack:0,data:'a',connected:true});
  assert.deepEqual(await run({...send,seq:3,data:'c',ack:1}),{seq:1,ack:1,data:'b',connected:true});
  await run({...send,seq:3,data:'duplicate'});
  await run({...send,seq:2,data:'stale'});
  assert.deepEqual(await run({...receive,seq:2,ack:3}),{seq:3,ack:1,data:'c',connected:true});
  assert.deepEqual(await run({...send,seq:4,ack:42}),{seq:2,ack:3,data:'',connected:true});
  // A request cannot claim to have read a peer batch that does not exist.
  assert.equal((await run(receive)).ack,2);
});

test('Guest and spectator grant, data, and revocation are independent',async t=>{
  const {run,offer,claim,send,receive,end}=fixture(t);
  const role='spectator', key=secret(), invite=secret();
  await run(offer);
  await run({...offer,role,invite});
  await run({...claim,role},403);
  await run(claim);
  await run({...claim,role,key,invite});
  await run({...send,data:'player'});
  await run({...send,role,data:'spectator'});
  await run({...receive,role},403);
  await run({...receive,key},403);
  assert.equal((await run({...receive,role,key})).data,'spectator');
  await run({...end,role});
  await run({...receive,role,key},403);
  assert.equal((await run(receive)).data,'player');
});

const mailboxes=['guest',...Array.from({length:9},(_,i)=>'guest'+(i+1)),'spectator'];

test('Nine numbered guests, the legacy guest and the viewer have separate inboxes and ACKs',async t=>{
  const {DB,run,offer,claim,send,receive}=fixture(t);
  const links=mailboxes.map((role,i)=>({role,key:secret(),invite:secret(),seq:i+1}));
  await Promise.all(links.map(({role,invite})=>run({...offer,role,invite})));
  assert.equal(DB.db.prepare('SELECT count(*) AS n FROM wire').get().n,links.length);
  await Promise.all(links.map(({role,key,invite})=>run({...claim,role,key,invite})));
  await Promise.all(links.map(async({role,key,invite,seq})=>{
    assert.deepEqual(await run({...send,role,invite,seq,data:'pose '+role}),
      {seq:0,ack:0,data:'',connected:true});
    assert.deepEqual(await run({...receive,role,key,seq:seq+10,ack:seq,data:'reply '+role}),
      {seq,ack:0,data:'pose '+role,connected:true});
  }));
  for (const {role,key,invite,seq} of links) {
    assert.deepEqual(await run({...offer,op:'peek',role,invite,side:'host',ack:0}),
      {seq:seq+10,ack:seq,data:'reply '+role,connected:true});
    await run({...send,role,invite,seq:seq+1,ack:seq+10});
    assert.deepEqual(await run({...receive,role,key,seq:seq+11,ack:seq+1,freshOnly:true}),
      {seq:seq+1,ack:seq+10,data:'',connected:true});
  }
});

test('Guest credentials cannot claim, read, write or revoke an adjacent slot',async t=>{
  const {run,offer,claim,send,receive,end}=fixture(t);
  const links=mailboxes.map(role=>({role,key:secret(),invite:secret()}));
  await run({...offer,role:'guest1'});
  await run({...offer,role:'guest9',key:secret()},403);
  for (const {role,invite} of links) await run({...offer,role,invite});
  for (const [i,{role,key,invite}] of links.entries()) {
    const other=links[(i+1)%links.length];
    await run({...claim,role,key,invite:other.invite},403);
    await run({...claim,role,key,invite});
    await run({...send,role,invite,data:role});
    await run({...receive,role,key:other.key,seq:99,data:'wrong seat'},403);
    await run({...send,role,key:other.key,seq:99,data:'wrong sender'},403);
    await run({...offer,role,op:'peek',side:'host',ack:0,invite:other.invite},403);
    await run({...end,role,key:other.key},403);
    await run({...end,role,invite:other.invite},403);
    assert.deepEqual(await run({...receive,role,key}),{seq:1,ack:0,data:role,connected:true});
  }
});

test('Replacing and retiring one numbered guest leaves every other stream live',async t=>{
  const {run,offer,claim,send,receive,end}=fixture(t);
  const links=mailboxes.map(role=>({role,key:secret(),invite:secret()}));
  for (const {role,key,invite} of links) {
    await run({...offer,role,invite});
    await run({...claim,role,key,invite});
    await run({...send,role,invite,seq:8,data:role});
    await run({...receive,role,key,seq:9,ack:8,data:'reply '+role});
  }
  const role='guest5',old=links.find(p=>p.role===role),invite=secret(),key=secret();
  await run({...offer,role,invite});
  await run({...receive,role,key:old.key},403);
  await run({...send,role,invite:old.invite},403);
  await run({...end,role,invite:old.invite},403);
  assert.deepEqual(await run({...offer,op:'peek',role,invite,side:'host',ack:0}),
    {seq:0,ack:0,data:'',connected:false});
  await run({...claim,role,key,invite});
  assert.deepEqual(await run({...receive,role,key}),{seq:0,ack:0,data:'',connected:true});
  await run({...end,role,invite});
  await run({...receive,role,key},403);
  for (const link of links) if (link!==old) {
    assert.deepEqual(await run({...send,role:link.role,invite:link.invite,seq:7}),
      {seq:9,ack:8,data:'reply '+link.role,connected:true});
    assert.equal((await run({...receive,role:link.role,key:link.key})).data,link.role);
  }
});

test('Malformed mailbox names and credentials are rejected before any database access',async t=>{
  const {DB,run,offer,claim,send,receive,end}=fixture(t);
  let calls=0;
  DB.prepare=()=>{calls++;throw Error('Invalid request reached storage');};
  const peek={...offer,op:'peek',side:'host',ack:0};
  for (const role of [undefined,null,1,['guest1'],{},'','guest0','guest01','guest10','guest-1',
    'guest+1','guest1.0','Guest1','guest１',' guest1','guest9 ','guest1\n','guest1/2','spectator1']) {
    for (const packet of [offer,claim,send,receive,peek,end]) await run({...packet,role},400);
  }
  const role='guest9';
  for (const key of [null,1,{},[secret()],'',secret().slice(1),secret()+'0',secret().slice(1)+'=']) {
    await run({...receive,role,key},400);
    await run({...claim,role,invite:key},400);
    await run({...peek,role,key},400);
    await run({...end,role,invite:key},400);
  }
  assert.equal(calls,0);
});

test('Only host exchanges extend the channel lifetime, and used or expired invites stay closed',async t=>{
  const {DB,run,offer,claim,send,receive}=fixture(t);
  let now=1_800_000_000_000;
  t.mock.method(Date,'now',()=>now);
  await run(offer);
  for (let i=0;i<6;i++) {
    now+=49_000;
    await run(send);
  }
  assert.equal(now,1_800_000_294_000);
  await run(offer);
  now+=6_000;
  await run(claim,403);
  const next=secret();
  await run({...offer,invite:next});
  await run({...claim,invite:next});
  now+=59_999;
  await run(receive);
  now++;
  await run(receive,403);
  await run(send,403);
  await run({...claim,invite:next},403);
  await run({...offer,room:randomUUID()});
  assert.equal(DB.db.prepare('SELECT count(*) AS n FROM wire').get().n,1);
});

test('Invalid origin, content type and malformed or oversized messages cannot reach D1',async t=>{
  const {DB,run,offer,send}=fixture(t);
  let calls=0;
  const prepare=DB.prepare.bind(DB);
  DB.prepare=sql=>{calls++;return prepare(sql);};
  const body=JSON.stringify(offer);
  for (const [path,options,status] of [
    ['/wire',{},405],
    ['/wire?key=invalid',{method:'POST',headers,body},404],
    ['/wire',{method:'POST',headers:{...headers,Origin:origin+'.bad'},body},403],
    ['/wire',{method:'POST',headers:{...headers,Origin:'null'},body},403],
    ['/wire',{method:'POST',headers:{'Content-Type':'application/json'},body},403],
    ['/wire',{method:'POST',headers:{...headers,'Content-Type':'text/plain'},body},415],
    ['/wire',{method:'POST',headers,body:'['},400],
    ['/wire',{method:'POST',headers,body:' '.repeat(210_000)},400],
    ['/wire',{method:'POST',headers:{...headers,'Content-Length':'250000'},body},400],
  ]) {
    const response=await relay(new Request(origin+path,options),{DB});
    assert.equal(response.status,status);
    assert.equal(await response.text(),'{}');
  }
  for (const change of [{key:'bad'},{role:'viewer'},{room:''},{side:'other'},{op:'rotate'},
      {seq:0},{seq:1.1},{seq:Number.MAX_SAFE_INTEGER+1},{ack:-1},{ack:null},{data:null},
      {data:'x'.repeat(64001)},{data:'é'.repeat(32001)}]) await run({...send,...change},400);
  await run({...offer,invite:offer.key},400);
  assert.equal(calls,0);
  await run(offer);
  const before=calls;
  await run({...send,data:'é'.repeat(32000)});
  assert.equal(calls-before,1);
  DB.prepare=()=>{throw Error('private failure');};
  await run(send,503);
});

test('An idle probe requires the current host and invitation and never mutates the lease or inboxes',async t=>{
  const {DB,run,offer,claim,send,receive}=fixture(t);
  let now=1_800_000_000_000;
  t.mock.method(Date,'now',()=>now);
  const peek={...offer,op:'peek',side:'host',ack:0};
  await run(offer);
  const read=()=>DB.db.prepare('SELECT * FROM wire').get();
  const start=read();
  now+=10_000;
  assert.deepEqual(await run(peek),{seq:0,ack:0,data:'',connected:false});
  assert.deepEqual(read(),start);
  await run({...peek,key:claim.key},403);
  await run({...peek,invite:secret()},403);
  await run({...peek,invite:undefined},400);
  await run({...peek,side:'peer'},400);
  await run({...peek,ack:-1},400);
  await run(claim);
  await run({...send,data:'last packet'});
  await run({...receive,data:'rejoin',ack:1});
  const active=read();
  now+=55_000;
  assert.deepEqual(await run(peek),{seq:1,ack:1,data:'rejoin',connected:true});
  assert.deepEqual(await run({...peek,ack:1}),{seq:1,ack:1,data:'',connected:true});
  assert.deepEqual(read(),active);
  now+=5000;
  assert.equal((await run(peek)).connected,true);
  await run({...receive,seq:2});
  assert.equal(read().expires,active.expires);
  now+=49_999;
  assert.equal((await run(peek)).connected,true);
  now++;
  await run(peek,403);
  await run({...receive,seq:3},403);
});

test('A replacement invitation does not inherit the previous peer’s recovery window',async t=>{
  const {run,offer,claim,send}=fixture(t);
  let now=1_800_000_000_000;
  t.mock.method(Date,'now',()=>now);
  await run(offer);
  await run(claim);
  await run(send);
  const invite=secret();
  await run({...offer,invite});
  now+=60_000;
  await run({...claim,invite},403);
});

test('Fresh-only exchanges omit duplicate bodies and retain cumulative acknowledgements',async t=>{
  const {run,offer,claim,send,receive}=fixture(t);
  await run(offer);
  await run(claim);
  await run({...send,data:'first'});
  assert.equal((await run({...receive,freshOnly:true})).data,'first');
  assert.equal((await run({...receive,seq:2,ack:1,freshOnly:true})).data,'');
  assert.equal((await run({...send,seq:2,data:'second',invite:offer.invite,freshOnly:true})).ack,1);
  assert.equal((await run({...receive,seq:3,ack:1,freshOnly:true})).data,'second');
});
