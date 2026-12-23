import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {BrowserRoom,Channel} from './bridge.js';
import {linkHealth,UploadWindow} from './quality.js';

const secret=()=>randomBytes(32).toString('base64url');
const snapshot=(tick,extra={})=>({type:'state',status:'playing',round:1,phase:'live',tick,
  players:Array.from({length:10},(_,i)=>({id:i,alive:true,x:i,y:0,z:3,inventory:['weapon','ammo'],
    health:100,armor:50,walking:false,crouching:true,damage:0,weapon:'covert'})),
  events:[],equipment:[],...extra});

// Drive the production channel codec and admission handshake on a local
// clock. Capture outgoing buffers the same way the host MessagePort does.
async function pair(t,legacy=false){
  const clock={now:0},id=randomUUID();
  t.mock.method(performance,'now',()=>clock.now);
  const room=randomUUID(),invite=secret();
  const info={role:'guest5',room,invite};
  function endpoint(side){
    const frames=[],messages=[];
    let report,resolve;
    const ch=new Channel({...info,key:secret(),rtc:(_,event)=>{
      report=event;
      return {send(data){frames.push(typeof data==='string'?data:structuredClone(data,{transfer:[data]}))},
        close(){},answer(){}};
    }},side,(_,p)=>{messages.push(p);resolve?.(p)},()=>assert.fail('Unexpected disconnect'));
    ch.id=ch.peerId=id;
    ch.connected=true;
    t.after(()=>ch.stop());
    return {ch,frames,messages,emit:(...args)=>report(...args),
      receive:frame=>new Promise(done=>{resolve=done;report('data',frame)})};
  }
  const host=endpoint('host'),guest=endpoint('peer');
  host.ch.slot=5;
  async function handshake(from,to,packet){
    from.send(id,packet);
    const seq=++from.seq,list=from.batch(seq);
    if(legacy)list[0][3]&=15;
    await to.apply({seq,ack:from.read},list);
  }
  await handshake(guest.ch,host.ch,{type:'join',invite});
  await handshake(host.ch,guest.ch,{type:'welcome',token:secret()});
  await host.ch.apply({seq:++guest.ch.seq,ack:host.ch.seq},[]);
  host.ch.negotiate(id);
  guest.ch.negotiate(id,'v=0',1);
  for(const link of [host,guest]){
    link.emit('open');
    link.frames.length=link.messages.length=0;
  }
  return {id,host,guest,clock};
}

test('binary Direct preserves event order and byte accounting alongside a text relay heartbeat',async t=>{
  const {host,guest,clock,id}=await pair(t);
  let relay,uploaded;
  t.mock.method(globalThis,'fetch',async(_,opts)=>{
    uploaded=opts.body.length;
    relay=JSON.parse(opts.body);
    return Response.json({ack:0,seq:0,data:'',connected:true});
  });
  const initial=host.ch.diagnostics().directBytes;
  clock.now=45;
  host.ch.lastLease=-10_000;
  host.ch.send(id,snapshot(3,{events:[{type:'shot'}]}));
  await host.ch.poll();
  const wire=host.frames[0];
  assert.ok(wire instanceof ArrayBuffer);
  assert.equal(typeof relay.data,'string');
  const header=new DataView(wire);
  assert.equal(header.getFloat64(0),relay.seq);
  assert.equal(header.getFloat64(8),relay.ack);
  assert.deepEqual(Buffer.from(wire,17),Buffer.from(relay.data,'base64url'));
  const text=JSON.stringify({seq:relay.seq,ack:relay.ack,ping:false,data:relay.data});
  assert.ok(wire.byteLength<.8*text.length);
  const readings=host.ch.diagnostics();
  assert.equal(readings.directBytes-initial,wire.byteLength);
  assert.equal(readings.relayUploaded,uploaded);
  assert.equal(readings.uploadBps,Math.round((readings.directBytes+uploaded)/2));
  assert.ok(readings.relayBytes>uploaded);
  assert.deepEqual(await guest.receive(wire),snapshot(3,{events:[{type:'shot'}]}));
  await guest.ch.apply(relay); // Duplicate path carries no duplicate cue.
  host.ch.send(id,snapshot(6,{events:[{type:'death'}]}));
  await host.ch.poll();
  assert.deepEqual(await guest.receive(host.frames[1]),snapshot(6,{events:[{type:'death'}]}));
  assert.deepEqual(guest.messages.flatMap(p=>p.events),[{type:'shot'},{type:'death'}]);
});

test('older Direct peers retain text frames and the same state semantics',async t=>{
  const {host,guest,id}=await pair(t,true);
  host.ch.send(id,snapshot(6));
  await host.ch.poll();
  assert.equal(typeof host.frames[0],'string');
  assert.deepEqual(await guest.receive(host.frames[0]),snapshot(6));
});

test('a Direct path with inbound traffic but no outgoing progress reverts to Sites',async t=>{
  const {host,guest,clock}=await pair(t);
  let sent=0;
  t.mock.method(globalThis,'fetch',async()=>{
    sent++;
    return Response.json({seq:0,ack:0,connected:true,data:''});
  });
  // Guest sends heartbeats while all host-to-guest frames are blackholed.
  for(const at of [500,1000,1501]){
    clock.now=at;
    guest.ch.lastDirect=guest.ch.lastDirectAck=at;
    await guest.ch.poll();
    host.emit('data',guest.frames.shift());
    await nextTurn();
    await host.ch.poll();
  }
  assert.equal(host.ch.lastSeen,1501);
  assert.equal(host.ch.diagnostics().peerRoute,'Sites');
  assert.equal(host.ch.diagnostics().directDrops,1);
  assert.equal(host.ch.retryAt-clock.now,900+35*5);
  host.ch.disconnectRTC(true);
  assert.ok(host.ch.retryAt-clock.now>=5000);
  assert.ok(sent>0);
});

test('Direct dispatch continues while four old Sites exchanges are outstanding',async t=>{
  const {host,id}=await pair(t);
  host.ch.count=4;
  host.ch.send(id,snapshot(3));
  await host.ch.poll();
  assert.equal(host.frames.length,1);
  assert.equal(host.ch.count,4);
  assert.equal(host.ch.diagnostics().relayRequests,0);
});

test('all nine slots retry separately, including at the backoff cap',async t=>{
  const clock=5000;
  t.mock.method(performance,'now',()=>clock);
  const retries=[new Set(),new Set()];
  for(let slot=1;slot<=9;slot++){
    const ch=new Channel({role:'guest'+slot,key:secret(),invite:secret(),room:randomUUID()},'host');
    ch.slot=slot;
    ch.peerId=randomUUID();
    for(const [i,attempts] of [0,20].entries()){
      ch.attempts=attempts;
      ch.disconnectRTC(true);
      assert.ok(ch.retryAt-clock>=2500 && ch.retryAt-clock<=30000);
      retries[i].add(ch.retryAt);
    }
    ch.stop();
  }
  assert.deepEqual(retries.map(set=>set.size),[9,9]);
});

test('pressure coalesces only an intermediate pose and never delays a shot or phase change',async t=>{
  const {host,id,clock,guest}=await pair(t);
  const push=async(at,extra)=>{
    clock.now=at;
    host.ch.send(id,snapshot(at,extra));
    await host.ch.poll();
  };
  await push(10);
  host.emit('pressure');
  await push(60);
  assert.equal(host.frames.length,1);
  await push(70,{events:[{type:'shot'}]});
  assert.equal(host.frames.length,2);
  assert.equal(host.ch.diagnostics().pacedStates,1);
  const shot=await guest.receive(host.frames.at(-1));
  assert.equal(shot.tick,70);
  assert.deepEqual(shot.events,[{type:'shot'}]);
  await push(85,{phase:'roundEnd'});
  assert.equal(host.frames.length,3);
  await push(900);
  await push(950);
  assert.equal(host.frames.length,5);
});

test('the total upload includes idle and spectator channels but only active players are listed',async t=>{
  const {host,clock}=await pair(t);
  const relay=new UploadWindow();
  relay.record(0,250);
  const room=Object.create(BrowserRoom.prototype);
  room.format={ops:5,mrc:5,bots:false};
  room.channels=new Map([
    ['guest5',host.ch],
    ['spectator',{peerId:randomUUID(),diagnostics:()=>({uploadBps:relay.read(clock.now)})}],
    ['guest6',{slot:6,diagnostics:()=>({uploadBps:relay.read(clock.now)})}],
  ]);
  const info=room.diagnostics();
  assert.equal(info.uploadBps,host.ch.diagnostics().uploadBps+250);
  assert.deepEqual(info.peers.map(p=>p.slot),[5]);
  for(const secret of [host.ch.peerId,host.ch.meta.key,host.ch.invite])
    assert.ok(!JSON.stringify(info).includes(secret));
  clock.now=2000;
  assert.equal(room.diagnostics().uploadBps,0);
});

test('health reflects the current path and stale samples',()=>{
  const good={peerRoute:'Direct',rttMs:88,jitterMs:3,probes:8,missedProbes:0,recentFailures:5,recentRequests:10};
  assert.equal(linkHealth({}),'checking');
  assert.equal(linkHealth(good),'good');
  assert.equal(linkHealth({...good,peerRoute:'Sites'}),'weak');
  assert.equal(linkHealth({...good,missedProbes:1}),'weak');
  assert.equal(linkHealth({...good,jitterMs:100}),'weak');
  assert.equal(linkHealth({...good,rttMs:220}),'weak');
  assert.equal(linkHealth({...good,lastSeenMs:1600}),'stalled');
});

test('custom relay moves promptly while sending commands, then returns to idle cadence',async t=>{
  const {guest,clock,id}=await pair(t);
  const ch=guest.ch;
  ch.disconnectRTC();
  ch.playing=true;
  ch.io={async run(body){return {result:{seq:ch.read+1,ack:body.seq},decoded:[]}},close(){}};
  clock.now=15;
  ch.send(id,{type:'input',seq:1,input:{forward:1,yaw:0,pitch:0}});
  await ch.poll();
  assert.equal(ch.next-clock.now,30); // Initial edge before measuring HTTP.
  clock.now+=130;
  ch.send(id,{type:'input',seq:2,input:{forward:1,yaw:0,pitch:0}});
  await ch.poll();
  assert.equal(ch.next-clock.now,35); // A steady hold uses fewer requests.
  clock.now+=200;
  await ch.poll();
  assert.equal(ch.next-clock.now,72);
});

test('relay jitter alone never slows a custom host, severe queue pressure can',async t=>{
  const {host,clock,id}=await pair(t);
  const ch=host.ch;
  ch.disconnectRTC();
  ch.count=3;
  ch.io={async run(body){return {result:{seq:ch.read+1,ack:body.seq},decoded:[]}},close(){}};
  ch.rtt=300;ch.jitter=70;ch.measuredAt=0;
  clock.now=50;
  ch.send(id,snapshot(3));
  await ch.poll();
  clock.now=100;
  ch.send(id,snapshot(6));
  await ch.poll();
  assert.equal(ch.lastDispatch,100);
  ch.rtt=475;
  clock.now=150;
  ch.send(id,snapshot(9));
  await ch.poll();
  assert.equal(ch.lastDispatch,100);
  clock.now=180;
  await ch.poll();
  assert.equal(ch.lastDispatch,180);
  assert.equal(ch.pending.length,0);
  ch.httpAverage=150; // A measured spare pipeline slot despite a slow ACK.
  clock.now=230;
  ch.send(id,snapshot(12));
  await ch.poll();
  assert.equal(ch.lastDispatch,230);
  ch.httpAverage=210;
  clock.now=280;
  ch.send(id,snapshot(15));
  await ch.poll();
  assert.equal(ch.lastDispatch,230);
});

test('host relay budget tracks active mailboxes, socket queueing and multiplexed recovery',t=>{
  t.mock.method(performance,'now',()=>500);
  const room=Object.create(BrowserRoom.prototype);
  const guests=Array.from({length:9},(_,i)=>({peerId:String(i)}));
  room.channels=new Map(guests.map((ch,i)=>[i,ch]));
  const wire={name:'https://test.invalid/wire',fetchStart:10,requestStart:12,nextHopProtocol:'h2'};
  room.observeRelay({...wire,name:'https://test.invalid/image',requestStart:150});
  room.observeRelay(wire);
  assert.equal(room.relayLimit(500),4);
  room.observeRelay({...wire,nextHopProtocol:'http/1.1'});
  assert.equal(room.relayLimit(500),1);
  assert.equal(room.relayLimit(2501),4);
  room.observeRelay({...wire,requestStart:74});
  assert.equal(room.relayLimit(500),1);
  guests.slice(2).forEach(g=>{g.direct=true});
  assert.equal(room.relayLimit(500),2);
  guests[1].silent=true;
  assert.equal(room.relayLimit(500),4);
});

test('a busy host keeps poses fresh and still retries a stuck relay exchange',async t=>{
  const {host,id,clock}=await pair(t);
  host.ch.disconnectRTC();
  host.ch.relayLimit=()=>1;
  host.ch.playing=true;
  host.ch.count=1;
  host.ch.lastDispatch=0;
  let dispatched=0;
  t.mock.method(globalThis,'fetch',async()=>{
    dispatched++;
    return Response.json({ack:0,seq:0,data:'',connected:true});
  });
  clock.now=65;
  host.ch.send(id,snapshot(3));
  await host.ch.poll();
  assert.equal(dispatched,0);
  clock.now=360;
  host.ch.send(id,snapshot(6));
  await host.ch.poll();
  assert.equal(dispatched,1);
});
