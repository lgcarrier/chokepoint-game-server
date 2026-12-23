import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {setImmediate as turn} from 'node:timers/promises';
import {Channel} from './bridge.js';
import {openDirect,retainCandidate} from './direct.js';

const key=()=>randomBytes(32).toString('base64url');
const SDP='v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
const RTC=4,TRICKLE=32,VERIFY=128;
function channel(){
  return {
    label:'frimas',readyState:'connecting',bufferedAmount:0,sent:[],
    open(){this.readyState='open';this.onopen()},
    send(data){this.sent.push(data)},
    receive(data){this.onmessage({data})},
    close(){this.readyState='closed'},
  };
}
function browser(t){
  const peers=[];
  const old=globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection=class {
    constructor(config){this.config=config;this.added=[];peers.push(this)}
    createDataChannel(){return this.dc=channel()}
    async setLocalDescription(){
      this.signalingState='have-local-offer';
      this.localDescription={sdp:SDP};
      this.onicecandidate({candidate:null});
    }
    async setRemoteDescription(){}
    async addIceCandidate({candidate}){this.added.push(candidate)}
    close(){this.closed=true;this.dc?.close()}
  };
  t.after(()=>{
    if(old)globalThis.RTCPeerConnection=old;
    else delete globalThis.RTCPeerConnection;
  });
  return peers;
}

async function pair(t){
  const peers=browser(t);
  const id=randomUUID(),clock={now:50_000};
  t.mock.method(performance,'now',()=>clock.now);
  t.mock.method(globalThis,'fetch',async()=>Response.json({connected:true,ack:0,seq:0,data:''}));
  const info={room:randomUUID(),invite:key(),role:'guest4',key:key()};
  function link(side){
    const ch=new Channel(info,side,()=>{},()=>assert.fail('Unexpected seat loss'));
    ch.id=ch.peerId=id;
    ch.slot=4;
    ch.features=RTC|TRICKLE|VERIFY;
    ch.connected=true;
    ch.negotiate(id,side==='host'?undefined:SDP,1);
    t.after(()=>ch.stop());
    return ch;
  }
  const host=link('host'),guest=link('peer');
  await turn();
  const a=peers[0].dc,b=channel();
  peers[1].ondatachannel({channel:b});
  a.open();b.open();
  function checkRelay(){
    for(const link of [host,guest]){
      assert.equal(link.diagnostics().peerRoute,'Sites');
      assert.equal(link.diagnostics().directStatus,'checking');
      assert.equal(link.diagnostics().directVerifyMs,undefined);
    }
  }
  return {clock,host,guest,a,b,checkRelay,peers};
}

test('the actual gameplay stream must prove both directions before replacing Sites',async t=>{
  const {clock,host,guest,a,b,checkRelay}=await pair(t);
  checkRelay();
  for(let i=0;i<3;i++){
    const fromA=a.sent.shift(),fromB=b.sent.shift();
    assert.equal(fromA,fromB);
    clock.now+=45;
    b.receive(fromA);
    a.receive(fromB);
    if(i<2)checkRelay();
  }
  for(const ch of [host,guest]){
    assert.equal(ch.diagnostics().peerRoute,'Direct');
    assert.equal(ch.diagnostics().directVerifyMs,135);
    assert.equal(ch.diagnostics().directValidationFailures,0);
  }
});

test('one-way channels keep using Sites even with arriving frames and a successful pulse',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {host,guest,a,b,checkRelay}=await pair(t);
  // Both peers received the first challenge. Block every subsequent reply
  // from B to A. Even B, which still sees data, must not switch routes.
  b.receive(a.sent.shift());
  a.receive(b.sent.shift());
  b.receive(a.sent.shift());
  for(let i=1;i<=60;i++){
    b.receive(JSON.stringify({seq:i,ack:i,data:''}));
    b.receive(new ArrayBuffer(17));
  }
  for(const ch of [host,guest]){
    ch.probes={probes:20,missedProbes:0};
    await ch.poll();
    assert.ok(ch.diagnostics().relayRequests>0);
  }
  t.mock.timers.tick(2399);
  checkRelay();
  t.mock.timers.tick(1);
  for(const ch of [host,guest]){
    const info=ch.diagnostics();
    assert.equal(info.peerRoute,'Sites');
    assert.equal(info.directStatus,'waiting');
    assert.equal(info.directValidationFailures,1);
    assert.equal(info.directDrops,0);
    assert.equal(info.directReconnects,0);
  }
  assert.ok(host.retryAt>0);
  assert.equal(guest.retryAt,0);
  // Late confirmation from an expired connection cannot promote it.
  for(const dc of [a,b])dc.receive('+cp15');
  assert.equal(guest.diagnostics().peerRoute,'Sites');
});

test('lobby reads accelerate only during the first exchange of a new connection',async t=>{
  const {clock,host}=await pair(t);
  assert.equal(host.lobbyInterval(clock.now,false),100);
  host.count=1;
  assert.equal(host.lobbyInterval(clock.now,false),420);
  host.count=0;
  clock.now+=800;
  assert.equal(host.lobbyInterval(clock.now,false),420);
  assert.equal(host.lobbyInterval(clock.now,true),110);
  host.disconnectRTC(true);
  assert.equal(host.lobbyInterval(clock.now,false),420);
});

test('legacy links survive a transient ICE disconnect while terminal errors still fail',async t=>{
  const [events,peers]=[[],browser(t)];
  const rtc=openDirect({verify:false},(type,value)=>events.push([type,value]));
  t.after(()=>rtc.close());
  const pc=peers[0];
  await turn();
  pc.dc.open();
  assert.equal(events.filter(([type])=>type==='open').length,1);
  assert.deepEqual(pc.dc.sent,[]);
  pc.connectionState='disconnected';
  pc.onconnectionstatechange();
  pc.iceConnectionState='disconnected';
  pc.oniceconnectionstatechange();
  assert.equal(events.some(([type])=>type==='failed'),false);
  pc.dc.receive('still here');
  assert.deepEqual(events.at(-1),['data','still here']);
  pc.iceConnectionState='failed';
  pc.oniceconnectionstatechange();
  assert.equal(events.at(-1)[0],'failed');
});

test('late mapped candidates reach the browser after a full interface list with bounded overflow',async t=>{
  const peers=browser(t),sent=[],wire=new Set();
  const rtc=openDirect({trickle:true,discovery:true},(type,value)=>{if(type==='candidate')sent.push(value)});
  t.after(()=>rtc.close());
  const pc=peers[0];
  await turn();
  rtc.answer(SDP);
  await turn();
  const candidate=(n,type)=>'candidate:'+n+' 1 udp 1 192.0.2.'+n+' 54000 typ '+type;
  const values=Array.from({length:18},(_,i)=>candidate(i+1,'host'));
  const mapped=Array.from({length:6},(_,i)=>candidate(i+20,'srflx'));
  for(const value of [...values,...mapped,mapped[0]]){
    pc.onicecandidate({candidate:{candidate:value}});
    if(retainCandidate(wire,value))rtc.candidate(value);
  }
  await turn();
  const expected=[...values.slice(0,16),...mapped.slice(0,4)];
  assert.deepEqual(sent,expected);
  assert.deepEqual([...wire],expected);
  assert.deepEqual(pc.added,expected);
});
