import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {Channel,MatchTransport} from './bridge.js';
import {relay} from '../sites-relay/relay.js';
import {localDB} from '../sites-relay/local-db.mjs';

const secret=()=>randomBytes(32).toString('base64url');
function pair(t){
  const info={role:'guest',room:randomUUID(),invite:secret()};
  const id=randomUUID();
  const sent=[],received=[],lost=[];
  const host=new Channel({...info,key:secret()},'host',(connection,packet)=>{
    host.id=connection;sent.push(packet);
  },fatal=>lost.push(fatal));
  const guest=new Channel({...info,key:secret()},'peer',(_,packet)=>received.push(packet),
    fatal=>lost.push(fatal));
  guest.peerId=id;
  t.after(()=>{host.stop();guest.stop()});
  return {id,host,guest,sent,received,lost};
}
async function message(ch){
  const seq=++ch.seq;
  const data=await ch.seal(seq,ch.batch(seq),true);
  return {seq,data,ack:ch.read};
}
async function admitted(t){
  const pairInfo=pair(t);
  const {id,host,guest,sent,received}=pairInfo;
  guest.send(id,{type:'join',invite:guest.invite});
  await host.apply(await message(guest));
  host.peerId=id;
  host.send(id,{type:'welcome',token:randomUUID()});
  await guest.apply(await message(host));
  await host.apply(await message(guest));
  sent.length=received.length=0;
  return pairInfo;
}
const state=(tick,extra={})=>({type:'state',phase:'live',round:1,players:Array.from({length:10},
  (_,i)=>({id:i,position:{x:4+i,y:5,z:6},speed:1,weapon:'pistol',walking:false,health:100})),
  events:[],equipment:[],status:'playing',tick,...extra});

test('Out-of-order relay snapshots preserve journal entries, equipment and probes exactly once',async t=>{
  for(const order of ['late','normal']){
    const {id,host,guest,received}=await admitted(t);
    const probe=randomUUID();
    host.send(id,state(1,{events:[{type:'shot'}],equipment:[{name:'detonate'}],probe}));
    const first=await message(host);
    host.send(id,state(2,{events:[{type:'damage'}]}));
    host.send(id,state(3));
    const latest=await message(host);
    assert.equal(host.diagnostics().coalescedStates,2);
    assert.ok(latest.data.length<JSON.stringify(state(1)).length);
    if(order==='normal')await guest.apply(first);
    await guest.apply(latest);
    await guest.apply(first);
    await guest.apply(latest);
    assert.equal(received.at(-1).tick,3);
    assert.deepEqual(received.flatMap(p=>p.events),[{type:'shot'},{type:'damage'}]);
    assert.deepEqual(received.flatMap(p=>p.equipment),[{name:'detonate'}]);
    // A retained full frame triggers the existing client echo. A compact
    // cue needs its own echo only if the client did not see that frame.
    const probes=[...received.map(p=>p.probe).filter(Boolean),...guest.pending.map(i=>i.packet.id)];
    assert.deepEqual(probes,[probe]);
    await host.apply(await message(guest));
    assert.deepEqual(host.pending,[]);
  }
});

test('Control boundaries including replay remain ordered and disable compression for the whole batch',async t=>{
  const {id,host,guest,received}=await admitted(t);
  host.send(id,state(31,{events:[{type:'roundEnd'}]}));
  host.send(id,state(32));
  host.send(id,{type:'restart'});
  host.send(id,{type:'welcome',token:secret()});
  host.send(id,state(0));
  host.send(id,state(1));
  const batch=await message(host);
  const sealed=Buffer.from(batch.data,'base64url');
  const plain=await crypto.subtle.decrypt(host.params(sealed.subarray(0,12),'host',batch.seq),
    await host.crypt,sealed.subarray(12));
  assert.ok(Array.isArray(JSON.parse(Buffer.from(plain).toString())));
  await guest.apply(batch);
  assert.deepEqual(received.map(p=>p.tick??p.type),[32,'restart','welcome',1]);
  assert.deepEqual(received[0].events,[{type:'roundEnd'}]);
  assert.deepEqual(received.at(-1).events,[]);
});

test('Short fire, release and repeated inventory transactions survive held-pose coalescing',async t=>{
  const {id,guest,host,sent}=await admitted(t);
  function input(seq,extra={}){
    guest.send(id,{type:'input',seq,viewTick:seq,input:{fire:false,forward:1,yaw:seq,...extra}});
  }
  input(1);input(2);input(3,{fire:true});input(4);input(5);
  input(6,{buy:'ammo'});input(7,{buy:'ammo'});
  input(8,{refund:'secammo'});input(9,{refund:'secammo'});
  input(10,{radio:'enemyspot'});input(11,{radio:'enemyspot'});
  const batch=await message(guest);
  await host.apply(batch);
  await host.apply(batch);
  assert.deepEqual(sent.map(p=>p.seq),[2,3,5,6,7,8,9,10,11]);
  assert.equal(sent[1].input.fire,true);
  assert.equal(sent[2].input.fire,false);
});

test('Idle host uses read-only discovery and renews a lease without leaking secrets into diagnostics',async t=>{
  const {host,guest,id,sent,lost}=pair(t);
  const DB=localDB();
  t.after(()=>DB.close());
  const origin='https://match.test';
  let now=0;
  t.mock.method(performance,'now',()=>now);
  host.lastSuccess=host.lastLease=host.lastSeen=now;
  let fail=false;
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    if(fail)throw Error('temporarily offline');
    return await relay(new Request(origin+path,{...options,headers:{...options.headers,Origin:origin}}),{DB});
  });
  async function register(ch,op){
    const res=await fetch('/wire',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...ch.meta,invite:ch.invite,op})});
    assert.equal(res.status,200);
  }
  await register(host,'offer');
  const row=()=>DB.db.prepare('SELECT host_seq AS seq FROM wire').get().seq;
  for(let i=0;i<15;i++){await host.poll();now+=1000}
  assert.equal(row(),0);
  assert.equal(host.diagnostics().relayProbes,15);
  await host.poll();
  assert.ok(row()>0);
  await register(guest,'claim');
  guest.send(id,{type:'join',invite:guest.invite});
  fail=true;
  await guest.poll();
  assert.equal(guest.diagnostics().relayFailures,1);
  assert.equal(guest.pending.length,1);
  fail=false;
  now+=500;
  await guest.poll();
  await host.poll();
  assert.equal(sent[0]?.type,'join');
  assert.deepEqual(lost,[]);
  const report=host.diagnostics();
  assert.equal(report.relayRequests,17);
  assert.ok(report.relayBytes>1000);
  for(const value of [host.meta.key,host.invite,host.meta.room,id]){
    assert.ok(!JSON.stringify(report).includes(value));
  }
});

test('Round trip and jitter use cumulative acknowledgements, reset on path change and expire',async t=>{
  const {host}=await admitted(t);
  let now=132;
  t.mock.method(performance,'now',()=>now);
  host.sample={seq:host.seq,time:100};
  host.sampleAck(host.seq-1);
  assert.equal(host.diagnostics().rttMs,undefined);
  host.sampleAck(host.seq);
  assert.equal(host.diagnostics().rttMs,32);
  now=550;
  host.sample={seq:++host.seq,time:510};
  host.sampleAck(host.seq);
  assert.equal(host.diagnostics().rttMs,34);
  assert.equal(host.diagnostics().jitterMs,8);
  now+=3200;
  assert.equal(host.diagnostics().rttMs,undefined);
  host.disconnectRTC();
  assert.equal(host.rtt,undefined);
});

test('Failed RTC returns to Sites, retries with bounded delay and ignores stale signalling',async t=>{
  const prior=globalThis.RTCPeerConnection;
  t.after(()=>{globalThis.RTCPeerConnection=prior});
  const peers=[];
  globalThis.RTCPeerConnection=class {
    constructor(config){this.config=config;peers.push(this)}
    createDataChannel(label){
      this.dc={label,readyState:'connecting',bufferedAmount:0,send(){},close(){}};
      return this.dc;
    }
    async setLocalDescription(){
      this.signalingState='have-local-offer';
      this.localDescription={sdp:'v=0\r\n'};
      this.onicecandidate({candidate:null});
    }
    async setRemoteDescription(){this.answer=true}
    close(){this.closed=true}
  };
  // Compare absolute deadlines. Subtracting a fractional clock reading
  // from the rounded deadline can lose precision at the 30 s cap.
  let now=268.003;
  t.mock.method(performance,'now',()=>now);
  const {host,id}=await admitted(t);
  await host.negotiate(id);
  assert.deepEqual(peers[0].config,{iceServers:[]});
  function verify({dc}){
    dc.readyState='open';
    dc.onopen();
    assert.equal(host.diagnostics().peerRoute,'Sites');
    for(const data of ['?cp15','!cp15','+cp15'])dc.onmessage({data});
  }
  verify(peers[0]);
  await nextTurn();
  assert.equal(host.diagnostics().peerRoute,'Direct');
  peers[0].dc.onclose();
  assert.equal(host.diagnostics().peerRoute,'Sites');
  assert.equal(host.retryAt,now+2500);
  // Hold HTTP while advancing the RTC retry clock.
  host.count=4;
  now+=2499;
  await host.poll();
  assert.equal(peers.length,1);
  now++;
  await host.poll();
  await nextTurn();
  assert.equal(peers.length,2);
  peers[0].dc.onclose();
  host.signal(id,{generation:1,sdp:'v=0\r\n'});
  assert.ok(!peers[1].answer && !peers[1].closed);
  host.signal(id,{generation:2,sdp:'v=0\r\n'});
  assert.ok(peers[1].answer);
  verify(peers[1]);
  assert.equal(host.diagnostics().directReconnects,1);
  assert.equal(host.diagnostics().directDrops,1);
  host.attempts=20;
  host.disconnectRTC(true);
  assert.equal(host.retryAt,now+30_000);
  host.leave();
  assert.equal(host.retryAt,0);
});

test('only a live numbered relay player gets an extra dispatch timer, cancelled on shutdown',async t=>{
  let now=1000,requests=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  for(const role of ['guest1','spectator','guest']){
    const ch=new Channel({role,room:randomUUID(),invite:secret()},'peer',()=>{},()=>{});
    ch.io={run:async()=>{requests++;return {result:{connected:true},httpMs:90}},close(){}};
    ch.playing=true;
    ch.timing.record(now,0,{httpMs:90});
    if(role!=='spectator')ch.send('test',{type:'input',input:{}});
    ch.timer=setInterval(()=>{},60_000);
    t.after(()=>ch.stop());
    await ch.poll();
    assert.equal(ch.next-now,role==='guest1'?50:72);
    assert.equal(!!ch.commandTimer,role==='guest1');
    const before=requests;
    if(role==='guest1'){
      now+=50;
      t.mock.timers.tick(50);
      await nextTurn();
      assert.equal(requests,before+1);
      ch.direct={};
      now+=50;
      t.mock.timers.tick(50);
      await nextTurn();
      assert.equal(requests,before+1);
      ch.direct=null;
      await ch.poll();
    }
    ch.stop();
    const after=requests;
    now+=100;
    t.mock.timers.tick(100);
    await nextTurn();
    assert.equal(requests,after);
  }
});

test('A sleeping guest uses normal reconnect logic inside the longer seat reservation',async t=>{
  const {guest,lost}=await admitted(t);
  guest.connected=true;
  guest.onlost=fatal=>{lost.push(fatal);guest.stop()};
  t.mock.method(performance,'now',()=>guest.lastSeen+70_000);
  await guest.poll();
  assert.deepEqual(lost,[false]);
});

test('An expired relay lease cannot evict two healthy direct clients or cause a retry flood',async t=>{
  const {host,guest,lost}=await admitted(t);
  let now=performance.now()+70_000,requests=0,frames=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.method(globalThis,'fetch',async()=>{
    requests++;
    return new Response('{}',{status:403});
  });
  for(const ch of [host,guest]){
    ch.connected=true;
    ch.direct={readyState:'open',bufferedAmount:0,send(){frames++}};
    ch.lastDirect=ch.lastSeen=now;
    await ch.poll();
    now+=250;
    await ch.poll();
    assert.ok(ch.diagnostics().relayUnavailable);
    assert.equal(ch.diagnostics().peerRoute,'Direct');
    assert.ok(!ch.dead);
  }
  assert.equal(requests,2);
  assert.equal(frames,4);
  assert.deepEqual(lost,[]);
});

test('A host choosing relay only prevents RTC initiation on player and spectator channels',async t=>{
  const prior={location:globalThis.location,Worker:globalThis.Worker,RTCPeerConnection:globalThis.RTCPeerConnection};
  t.after(()=>Object.assign(globalThis,prior));
  let attempts=0;
  globalThis.location={href:'https://match.test/?private=host&relay=1'};
  globalThis.Worker=class {terminate(){}};
  globalThis.RTCPeerConnection=class {constructor(){attempts++}};
  t.mock.method(globalThis,'fetch',async()=>Response.json({seq:0,ack:0,connected:false,data:''}));
  const socket=new MatchTransport();
  socket.owner.room=randomUUID();
  for(const role of ['guest','spectator']){
    await socket.owner.offer(role,secret());
    const host=socket.owner.channels.get(role);
    t.after(()=>host.stop());
    host.admit(randomUUID());
    await nextTurn();
    assert.equal(host.diagnostics().peerRoute,'Sites');
  }
  assert.equal(attempts,0);
  assert.equal(socket.diagnostics().route,'Host');
  assert.equal(socket.diagnostics().peerRoute,'Sites');
});

test('bursting an offline guest queue leaves a working host channel for resume',async()=>{
  let lost;
  const ch=new Channel({role:'guest5',room:crypto.randomUUID(),key:secret(),invite:secret()},
    'host',()=>{},fatal=>{
      lost={fatal};
      ch.send(ch.id,null);
      ch.leave();
      ch.id=null;
    });
  ch.id=ch.peerId=crypto.randomUUID();
  const id=ch.id;
  for(let i=0;i<150 && !lost;i++)ch.send(id,{type:'state',events:[{id:i,sound:'a'.repeat(850)}]});
  assert.deepEqual(lost,{fatal:false});
  assert.equal(ch.dead || false,false);
  assert.deepEqual(ch.pending.map(p=>[p.id,p.packet]),[[id,null]]);
  ch.send(crypto.randomUUID(),{type:'welcome'});
  assert.equal(ch.pending.at(-1).packet.type,'welcome');
  ch.stop();
});
