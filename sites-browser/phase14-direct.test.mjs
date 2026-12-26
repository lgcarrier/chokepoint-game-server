import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {setImmediate as turn} from 'node:timers/promises';
import {Channel,MatchTransport} from './bridge.js';
import {openDirect} from './direct.js';

const secret=()=>randomBytes(32).toString('base64url');
function replace(t,name,value){
  const before=Object.getOwnPropertyDescriptor(globalThis,name);
  Object.defineProperty(globalThis,name,{configurable:true,value});
  t.after(()=>{if(before)Object.defineProperty(globalThis,name,before);else delete globalThis[name]});
}
function setup(t,role='play'){
  const clock={now:10_000};
  t.mock.method(performance,'now',()=>clock.now);
  t.mock.method(globalThis,'fetch',async()=>Response.json({connected:true,seq:0,ack:0,data:''}));
  replace(t,'location',{href:'https://game.invalid/?private='+role});
  replace(t,'RTCPeerConnection',class {});
  replace(t,'navigator',{connection:new EventTarget()});
  return clock;
}
function link(t,slot,side='host'){
  const id=randomUUID();
  const rtc=(options,report)=>({options,report,close(){},send(){}});
  const ch=new Channel({role:'guest'+slot,key:secret(),invite:secret(),room:randomUUID(),rtc},side);
  t.after(()=>ch.stop());
  ch.features=36; // RTC and trickle, text framing to inject precise ACKs.
  ch.slot=slot;ch.id=ch.peerId=id;ch.playing=ch.connected=true;
  ch.negotiate(id,side==='peer'?'v=0':undefined,1);
  return ch;
}
async function establish(ch,clock,rtt=60){
  clock.now+=100;
  ch.pc.report('open');
  clock.now+=rtt;
  ch.pc.report('data',JSON.stringify({seq:1,ack:ch.seq,data:''}));
  await turn();
  assert.equal(ch.diagnostics().rttMs,rtt);
}

test('a proven path expedites receive silence and one-way stalls independently of pulse traffic',async t=>{
  const clock=setup(t);
  for(const [slot,receive] of [[2,false],[7,true]]){
    const ch=link(t,slot);
    await establish(ch,clock);
    const old=ch.pc;
    old.report('path','mapped');
    const live=ch.diagnostics();
    assert.equal(live.directSetupMs,100);
    assert.equal(live.directPath,'mapped');
    assert.equal(live.directStatus,'connected');
    assert.equal(live.directRetryable,false);
    clock.now+=600;
    await ch.poll();
    assert.equal(ch.direct,old);
    if(receive){
      old.report('data',JSON.stringify({seq:2,ack:ch.directAckSeq,data:''}));
      await turn();
      clock.now+=450;
    }else clock.now+=50;
    old.report('probes',{probes:30,missedProbes:0});
    await ch.poll();
    const fallback=ch.diagnostics();
    assert.equal(fallback.directDrops,1);
    assert.equal(fallback.peerRoute,'Sites');
    assert.ok(fallback.relayRequests>0);
    assert.equal(fallback.directSetupMs,undefined);
    assert.equal(fallback.directPath,undefined);
    assert.equal(fallback.directStatus,'waiting');
    assert.equal(ch.retryAt-clock.now,375+slot*35);
    clock.now=ch.retryAt;
    await ch.poll();
    old.report('path','host');
    old.report('open');
    assert.equal(ch.diagnostics().directPath,undefined);
    assert.equal(ch.diagnostics().directAttempts,2);
    assert.equal(ch.diagnostics().directStatus,'checking');
    ch.pc.report('open');
    ch.pc.report('failed');
    assert.ok(ch.retryAt-clock.now>=5000,'opening without an ACK cannot reset the retry backoff');
  }
});

test('high RTT and idle lobbies retain a longer grace period',async t=>{
  const clock=setup(t);
  for(const live of [true,false]){
    const ch=link(t,1);
    ch.playing=live;
    await establish(ch,clock,live?310:35);
    clock.now+=1050;
    await ch.poll();
    assert.equal(ch.diagnostics().peerRoute,'Direct');
  }
});

test('a local host retry skips healthy or freshly negotiating links and staggers the eligible slots',t=>{
  const clock=setup(t,'host');
  replace(t,'Worker',class {terminate(){}});
  const socket=new MatchTransport();
  socket.opened();
  const room=socket.owner;
  room.format=true;
  t.after(()=>{room.channels.clear();socket.closed()});
  const links=Array.from({length:9},(_,i)=>link(t,i+1));
  const [healthy,fresh,...relayed]=links;
  for(const ch of links)room.channels.set(ch.meta.role,ch);
  healthy.pc.report('open');
  for(const ch of relayed)ch.pc.report('failed');
  assert.equal(socket.retryDirect(),true);
  assert.equal(socket.retryDirect(),false);
  assert.ok(healthy.direct && fresh.pc);
  assert.equal(new Set(relayed.map(ch=>ch.retryAt)).size,7);
  for(const ch of relayed)assert.equal(ch.retryAt-clock.now,100+45*ch.slot);
  clock.now+=2600;
  navigator.connection.dispatchEvent(new Event('change'));
  assert.ok(healthy.direct);
  assert.equal(fresh.pc,null);
  assert.equal(fresh.retryAt-clock.now,190);
});

test('guest retries are local, generation scoped and bounded across network changes',async t=>{
  const clock=setup(t);
  const socket=new MatchTransport();
  await turn();
  const ch=socket.channel=link(t,3,'peer');
  assert.equal(socket.retryDirect(),false);
  ch.pc.report('failed');
  assert.equal(socket.retryDirect(),true);
  assert.equal(socket.retryDirect(),false);
  navigator.connection.dispatchEvent(new Event('change'));
  assert.deepEqual(ch.pending.map(p=>p.packet),[{type:'rtc',retry:true,fast:true,generation:1}]);
  assert.equal(ch.discovery,undefined);
  clock.now+=5100;
  navigator.connection.dispatchEvent(new Event('change'));
  assert.equal(ch.pending.length,2);
  clock.now+=5100;
  ch.features=4; // No incremental negotiation on legacy guests.
  assert.equal(socket.retryDirect(),false);
  socket.closed();
  assert.equal(socket.retryDirect(),false);
});

test('guest relay-only also applies to resumes and cannot be lifted by retries or discovery',async t=>{
  setup(t,'play&relay=1');
  const ticket={role:'guest2',room:randomUUID(),invite:secret(),key:secret(),allowDirect:true};
  replace(t,'sessionStorage',{getItem:()=>JSON.stringify(ticket),setItem(){}});
  const socket=new MatchTransport();
  await turn();
  t.after(()=>socket.closed());
  await socket.join({room:ticket.room,type:'resume',slot:2});
  await socket.channel.apply({seq:1,ack:0},[[1,socket.id,{type:'welcome'},63]]);
  socket.channel.signal(socket.id,{sdp:'v=0',generation:1});
  assert.equal(socket.setDiscovery(true),false);
  assert.equal(socket.retryDirect(),false);
  assert.equal(socket.diagnostics().directAttempts,0);
  assert.equal(socket.diagnostics().directStatus,'off');
});

test('only the selected ICE pair contributes to a private address-free route category',async t=>{
  let pc;
  const ice=new EventTarget();
  replace(t,'RTCPeerConnection',class {
    constructor(){pc=this;this.sctp={transport:{iceTransport:ice}}}
    createDataChannel(label){return this.dc={label}}
    async setLocalDescription(){this.localDescription={sdp:'v=0'};this.onicecandidate({candidate:null})}
    async getStats(){return this.stats}
    close(){}
  });
  const paths=[];
  const direct=openDirect({},(type,value)=>{if(type==='path')paths.push(value)});
  t.after(()=>direct.close());
  pc.stats=new Map([
    ['transport',{type:'transport',selectedCandidatePairId:'selected'}],
    ['other',{type:'candidate-pair',nominated:true,state:'succeeded',localCandidateId:'mapped',remoteCandidateId:'host'}],
    ['selected',{type:'candidate-pair',nominated:true,state:'succeeded',localCandidateId:'host',remoteCandidateId:'host'}],
    ['host',{candidateType:'host',address:'192.0.2.1'}],
    ['mapped',{candidateType:'srflx',address:'192.0.2.2'}],
  ]);
  pc.dc.onopen();
  await turn();
  const refresh=async()=>{ice.dispatchEvent(new Event('selectedcandidatepairchange'));await turn()};
  pc.stats.delete('transport');
  await refresh(); // Ambiguous.
  pc.stats.delete('selected');
  await refresh();
  ice.getSelectedCandidatePair=()=>({local:{type:'host'},remote:{type:'prflx',address:'192.0.2.3'}});
  await refresh();
  direct.close();
  await refresh();
  assert.deepEqual(paths,['host',undefined,'mapped','mapped']);
});

test('only the departing transport forgets its Sites return ticket',async t=>{
  setup(t);
  const storage=new Map();
  replace(t,'sessionStorage',{getItem:key=>storage.get(key),setItem:(k,v)=>storage.set(k,v),
    removeItem:key=>storage.delete(key)});
  t.mock.method(Channel.prototype,'start',()=>{});
  const room=randomUUID(),name='frimas.channel.guest2.'+room;
  const spectator='frimas.channel.spectator.'+room;
  storage.set(spectator,'unchanged');
  const old=new MatchTransport();
  await turn();
  await old.join({type:'join',room,slot:2,invite:secret()});
  old.closed();
  assert.ok(storage.has(name),'ordinary connection loss must allow a resume');
  const fresh=new MatchTransport();
  await turn();
  await fresh.join({type:'join',room,slot:2,invite:secret()});
  old.forget();
  assert.ok(storage.has(name),'stale close must not remove the new ticket');
  fresh.deliver({type:'closed',reason:'left'});
  assert.ok(!storage.has(name));
  assert.equal(storage.get(spectator),'unchanged');
  fresh.closed();
});
