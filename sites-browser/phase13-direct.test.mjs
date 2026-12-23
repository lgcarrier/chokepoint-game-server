import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {Channel,MatchTransport} from './bridge.js';
import {openDirect,requestDirect,serveDirect} from './direct.js';

const candidate=n=>'candidate:'+n+' 1 udp 2122260223 192.0.2.'+n+' 56000 typ host';
const sdp='v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
const signal='signal';
const secret=()=>randomBytes(32).toString('base64url');

function replace(t,name,value){
  const prior=Object.getOwnPropertyDescriptor(globalThis,name);
  Object.defineProperty(globalThis,name,{configurable:true,value});
  t.after(()=>{
    if(prior)Object.defineProperty(globalThis,name,prior);
    else delete globalThis[name];
  });
}

function peers(t){
  const peers=[];
  replace(t,'RTCPeerConnection',class {
    constructor(config){this.config=config;peers.push(this);this.added=[];this.descriptions=[]}
    createDataChannel(label){
      return {label,readyState:'connecting',bufferedAmount:0,send(){},close(){}};
    }
    async setLocalDescription(){
      this.signalingState='have-local-offer';
      this.localDescription={sdp};
    }
    async setRemoteDescription(description){
      this.descriptions.push(description);
      await this.remote;
    }
    async addIceCandidate(c){
      this.added.push(c);
      if(c.candidate===candidate(2))throw Error('Unsupported interface');
    }
    gather(value){this.onicecandidate({candidate:value?{candidate:value}:null})}
    close(){this.closed=true}
  });
  return peers;
}

test('trickle sends SDP before gathering finishes and deduplicates included and later candidates',async t=>{
  const pcs=peers(t),events=[];
  const rtc=openDirect({trickle:true},(...args)=>events.push(args));
  t.after(()=>rtc.close());
  const pc=pcs[0];
  pc.localDescription.sdp+='a='+candidate(1)+'\r\n';
  pc.gather(candidate(1));
  await nextTurn();
  assert.deepEqual(events,[[signal,pc.localDescription.sdp]]);
  pc.gather(candidate(2));
  pc.gather(candidate(2));
  pc.gather('not a candidate');
  pc.gather(candidate(3)+'\nsomething');
  pc.gather(null);
  assert.deepEqual(events.slice(1),[['candidate',candidate(2)]]);
  rtc.close();
  pc.gather(candidate(4));
  assert.equal(events.length,2);
});

test('non-trickle peers wait for gathering and receive exactly one SDP without incremental messages',async t=>{
  const pcs=peers(t),events=[];
  const link=openDirect({},(...args)=>events.push(args));
  t.after(()=>link.close());
  const pc=pcs[0];
  pc.gather(candidate(1));
  await nextTurn();
  assert.deepEqual(events,[]);
  pc.localDescription.sdp+='a='+candidate(1)+'\r\n';
  pc.gather(null);
  await nextTurn();
  pc.gather(candidate(2));
  link.candidate(candidate(2));
  assert.deepEqual(events,[[signal,pc.localDescription.sdp]]);
  assert.deepEqual(pc.added,[]);
});

test('candidates wait for the asynchronous answer and browser rejections leave other paths usable',async t=>{
  const pcs=peers(t),events=[];
  const link=openDirect({trickle:true},(...args)=>events.push(args));
  t.after(()=>link.close());
  const pc=pcs[0],gate=Promise.withResolvers();
  pc.gather(null);
  await nextTurn();
  pc.remote=gate.promise;
  link.answer(sdp);
  link.answer(sdp);
  for(let i=1;i<=20;i++)link.candidate(candidate(i));
  link.candidate(candidate(1));
  assert.deepEqual(pc.added,[]);
  gate.resolve();
  await nextTurn();
  assert.equal(pc.descriptions.length,1);
  assert.deepEqual(pc.added,Array.from({length:16},(_,i)=>({candidate:candidate(i+1),sdpMLineIndex:0})));
  assert.equal(events.some(([type])=>type==='failed'),false);
});

test('the host worker forwards late candidates in both directions through its private message port',async t=>{
  const pcs=peers(t),links=new Set(),received=Promise.withResolvers();
  replace(t,'postMessage',({port,options})=>serveDirect(port,options,links));
  const link=requestDirect({trickle:true},(type,value)=>{
    if(type==='candidate')received.resolve(value);
  });
  t.after(()=>{link.close();for(const close of links)close()});
  const pc=pcs[0],added=Promise.withResolvers();
  pc.addIceCandidate=async value=>added.resolve(value);
  pc.gather(null);
  await nextTurn();
  pc.gather(candidate(1));
  assert.equal(await received.promise,candidate(1));
  link.answer(sdp);
  link.candidate(candidate(2));
  assert.deepEqual(await added.promise,{candidate:candidate(2),sdpMLineIndex:0});
});

async function pair(t,{legacy=false,allowDirect=true}={}){
  const id=randomUUID(),room=randomUUID(),invite=secret();
  const endpoint=side=>{
    const pcs=[];
    const rtc=(options,report)=>{
      const pc={options,report,received:[],send(){},answer(){},candidate(value){pc.received.push(value)},close(){}};
      pcs.push(pc);
      return pc;
    };
    const link=new Channel({role:'guest2',room,invite,key:secret(),allowDirect,rtc},side,
      (_,p)=>assert.notEqual(p.type,'rtc'),()=>assert.fail('Unexpected disconnect'));
    link.peerId=id;
    link.slot=2;
    t.after(()=>link.stop());
    return {link,pcs};
  };
  const host=endpoint('host'),guest=endpoint('peer');
  host.link.id=id;
  async function deliver(source,target,packet){
    if(packet)source.link.send(id,packet);
    const seq=++source.link.seq;
    const batch=source.link.batch(seq);
    if(legacy)for(const entry of batch)if(entry.length===4)entry[3]&=31;
    const data=await source.link.seal(seq,batch,true);
    await target.link.apply({seq,data,ack:source.link.read});
  }
  await deliver(guest,host,{type:'join',invite});
  await deliver(host,guest,{type:'welcome',token:secret()});
  host.link.negotiate(id);
  return {host,guest,id,deliver};
}

test('candidate batches reach only the admitted peer and generation, even after renegotiation',async t=>{
  const {host,guest,id,deliver}=await pair(t);
  const first=host.pcs[0];
  assert.equal(first.options.trickle,true);
  first.report(signal,sdp);
  first.report('candidate',candidate(1));
  await deliver(host,guest);
  assert.deepEqual(guest.pcs[0].received,[candidate(1)]);
  const old=guest.pcs[0];
  old.report(signal,sdp);
  old.report('candidate',candidate(2));
  await deliver(guest,host);
  assert.deepEqual(first.received,[candidate(2)]);
  host.link.disconnectRTC();
  host.link.negotiate(id);
  const next=host.pcs[1];
  first.report('candidate',candidate(3));
  next.report(signal,sdp);
  await deliver(host,guest);
  assert.equal(guest.pcs.length,2);
  const fresh=guest.pcs[1];
  const message={type:'rtc',generation:2,candidate:candidate(3)};
  guest.link.signal(randomUUID(),message);
  for(const generation of [undefined,0,1,3])guest.link.signal(id,{...message,generation});
  guest.link.signal(id,{...message,candidate:'candidate:'+'x'.repeat(513)});
  guest.link.signal(id,{...message,retry:true});
  assert.deepEqual(fresh.received,[]);
  guest.link.signal(id,message);
  guest.link.signal(id,message);
  assert.deepEqual(fresh.received,[candidate(3)]);
  assert.ok(!JSON.stringify(guest.link.diagnostics()).includes('192.0.2.'));
});

test('legacy peers disable incremental signaling and relay-only clients never negotiate',async t=>{
  const legacy=await pair(t,{legacy:true});
  assert.equal(legacy.host.pcs[0].options.trickle,false);
  legacy.host.link.signal(legacy.id,{generation:1,candidate:candidate(1)});
  assert.deepEqual(legacy.host.pcs[0].received,[]);
  const {host,guest,id}=await pair(t,{allowDirect:false});
  guest.link.signal(id,{generation:1,sdp});
  host.link.refreshDirect();
  guest.link.refreshDirect();
  assert.equal(host.pcs.length+guest.pcs.length,0);
});

test('network changes shorten host backoff once, with no restart on healthy links or other generations',async t=>{
  let now=10_000;
  t.mock.method(performance,'now',()=>now);
  const {host,guest,id,deliver}=await pair(t);
  host.pcs[0].report(signal,sdp);
  await deliver(host,guest);
  host.link.attempts=10;
  host.link.disconnectRTC(true);
  const before=host.link.retryAt;
  host.link.signal(id,{generation:2,retry:true});
  assert.equal(host.link.retryAt,before);
  const connection=new EventTarget();
  replace(t,'location',{href:'https://game.invalid/?private=play'});
  replace(t,'navigator',{connection});
  const socket=new MatchTransport();
  socket.channel=guest.link;
  await nextTurn();
  now+=2600;
  connection.dispatchEvent(new Event('change'));
  connection.dispatchEvent(new Event('change'));
  assert.equal(guest.link.pending.filter(p=>p.packet.retry).length,1);
  await deliver(guest,host);
  assert.equal(host.link.retryAt,now+190);
  now+=190;
  host.link.count=4;
  await host.link.poll();
  assert.equal(host.pcs.length,2);
  host.pcs[1].report('open');
  host.link.refreshDirect();
  assert.equal(host.link.direct,host.pcs[1]);
  socket.closed();
  now+=16000;
  connection.dispatchEvent(new Event('change'));
  assert.equal(guest.link.pending.length,0);
});

const cloudflare={iceServers:[{urls:'stun:stun.cloudflare.com:3478'}]};

test('the only optional ICE server requires explicit local opt-in',async t=>{
  const pcs=peers(t);
  for(const discovery of [undefined,false,'true',true]){
    const link=openDirect({discovery},()=>{});
    assert.deepEqual(pcs.at(-1).config,discovery===true?cloudflare:{iceServers:[]});
    link.close();
  }
});

test('a relayed guest can request prompt renegotiation without enabling discovery on the host',async t=>{
  let now=1000;
  t.mock.method(performance,'now',()=>now);
  const {host,guest,id,deliver}=await pair(t);
  host.pcs[0].report(signal,sdp);
  await deliver(host,guest);
  assert.equal(guest.pcs[0].options.discovery,false);
  guest.link.setDiscovery(true);
  await deliver(guest,host);
  assert.equal(host.link.retryAt,now+190);
  assert.equal(host.link.pc,null);
  host.link.count=4;
  now+=190;
  await host.link.poll();
  const retry=host.pcs[1];
  assert.equal(retry.options.discovery,false);
  host.link.signal(id,{generation:2,retry:true,fast:true,discovery:true});
  assert.equal(host.link.pc,retry); // Rapid requests cannot churn a new attempt.
  retry.report(signal,sdp);
  await deliver(host,guest);
  assert.equal(guest.pcs[1].options.discovery,true);
  guest.pcs[1].report('open');
  retry.report('open');
  guest.link.setDiscovery(false);
  host.link.setDiscovery(true);
  assert.equal(guest.link.direct,guest.pcs[1]);
  assert.equal(host.link.direct,retry);
  host.link.disconnectRTC();
  host.link.negotiate(id);
  assert.equal(host.pcs[2].options.discovery,true);
  host.pcs[2].report(signal,sdp);
  await deliver(host,guest);
  assert.equal(guest.pcs[2].options.discovery,false);
});

test('enabling discovery shortens host backoff and revocation prevents new STUN attempts',async t=>{
  let now=5000;
  t.mock.method(performance,'now',()=>now);
  const {host}=await pair(t);
  host.link.attempts=8;
  host.link.disconnectRTC(true);
  assert.ok(host.link.retryAt>now+20000);
  host.link.setDiscovery(true);
  assert.equal(host.link.retryAt,now+190);
  host.link.count=4;
  now=host.link.retryAt;
  await host.link.poll();
  assert.equal(host.pcs[1].options.discovery,true);
  host.link.setDiscovery(false);
  assert.equal(host.link.pc,null);
  assert.ok(host.link.retryAt>now);
  now=host.link.retryAt;
  await host.link.poll();
  assert.equal(host.pcs[2].options.discovery,false);
});

test('guest discovery follows negotiated policy, never the URL, ticket or incoming offer',async t=>{
  const pcs=peers(t);
  replace(t,'location',{href:'https://game.invalid/?private=play&discovery=1'});
  t.mock.method(globalThis,'fetch',async()=>Response.json({seq:0,ack:0,connected:true,data:''}));
  const ticket={role:'guest2',room:randomUUID(),invite:secret(),key:secret(),discovery:true};
  replace(t,'sessionStorage',{getItem:()=>JSON.stringify(ticket),setItem(_,value){
    assert.equal(JSON.parse(value).discovery,undefined);
  }});
  for(const [features,choice] of [[3,true],[63,false],[63,true]]){
    const socket=new MatchTransport();
    await nextTurn();
    assert.equal(socket.discoveryAvailable,false);
    assert.equal(socket.setDiscovery(true),false);
    await socket.join({room:ticket.room,type:'resume',slot:2});
    let available;
    socket.onmessage=()=>{
      available=socket.discoveryAvailable;
      assert.equal(socket.discoveryEnabled,false);
      if(choice)socket.setDiscovery(true);
    };
    const potential=features===63;
    await socket.channel.apply({seq:1,ack:0},[[1,socket.id,{type:'welcome'},features]]);
    assert.equal(available,potential);
    assert.equal(socket.discoveryEnabled,potential && choice);
    const count=pcs.length;
    socket.channel.signal(socket.id,{sdp,generation:1,discovery:true});
    assert.equal(pcs.length,count+Number(potential));
    if(potential)assert.deepEqual(pcs.at(-1).config,choice?cloudflare:{iceServers:[]});
    socket.closed();
    assert.equal(socket.discoveryAvailable,false);
  }
});

test('the host carries opt-in to future channels through Worker fallback and relay-only ignores it',async t=>{
  const pcs=peers(t);
  const workers=[];
  replace(t,'Worker',class {
    constructor(){workers.push(this);this.messages=[]}
    postMessage(message){this.messages.push(message)}
    terminate(){}
  });
  replace(t,'document',{});
  t.mock.method(globalThis,'fetch',async()=>Response.json({seq:0,ack:0,connected:false,data:''}));
  for(const direct of [true,false]){
    replace(t,'location',{href:'https://game.invalid/?private=host&discovery=1'+(direct?'':'&relay=1')});
    const socket=new MatchTransport(),proxy=workers.at(-1);
    assert.equal(socket.discoveryAvailable,direct);
    assert.equal(socket.discoveryEnabled,false);
    assert.equal(socket.setDiscovery(true),direct);
    assert.deepEqual(proxy.messages.at(-1),{type:'discovery',enabled:direct});
    if(direct){
      socket.setDiscovery(false);
      // A Worker message already queued before opt-out cannot override it.
      proxy.onmessage({data:{type:'direct',options:{discovery:true},port:{close(){},postMessage(){}}}});
      assert.deepEqual(pcs.at(-1).config,{iceServers:[]});
      for(const close of socket.owner.links)close();
      socket.setDiscovery(true);
    }
    proxy.onmessage({data:{type:'fallback'}});
    const room=socket.owner;
    assert.equal(room.discovery,direct);
    room.room=randomUUID();
    await room.offer('guest',secret(),3);
    const ch=room.channels.get('guest3');
    ch.features=63;
    const count=pcs.length;
    ch.admit(randomUUID());
    assert.equal(pcs.length,count+Number(direct));
    if(direct)assert.deepEqual(pcs.at(-1).config,cloudflare);
    ch.stop();
    room.channels.clear();
    socket.closed();
  }
});
