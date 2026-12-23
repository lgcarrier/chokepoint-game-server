import assert from 'node:assert/strict';
import test from 'node:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {screenGuard} from './room.js';
import {Channel,MatchTransport} from './bridge.js';
import {ExchangeWindow,InputClock,Pulse} from './quality.js';

function replaceGlobal(t,name,value) {
  const prior=Object.getOwnPropertyDescriptor(globalThis,name);
  Object.defineProperty(globalThis,name,{configurable:true,value});
  t.after(()=>{
    if (prior) Object.defineProperty(globalThis,name,prior);
    else delete globalThis[name];
  });
}

test('exchange results age out after 30 seconds and the diagnostic window is bounded',()=>{
  const window=new ExchangeWindow();
  window.record(0,true);
  window.record(25,false);
  window.record(50,true);
  assert.deepEqual(window.read(29999),{recentRequests:3,recentFailures:2});
  assert.deepEqual(window.read(30000),{recentRequests:2,recentFailures:1});
  assert.deepEqual(window.read(30050),{recentRequests:0,recentFailures:0});
  window.record(30051,true);
  for(let i=0;i<2048;i++) window.record(30052+i,false);
  assert.deepEqual(window.read(32100),{recentRequests:2048,recentFailures:0});
});

test('input clock measures each covered sample once, ignores stale ACKs and ages out percentiles',()=>{
  const clock=new InputClock();
  const empty={inputMedianMs:undefined,inputP95Ms:undefined};
  for(let i=1;i<=20;i++) clock.record(i,i*10);
  clock.acknowledge(20,210);
  clock.acknowledge(20,300);
  clock.acknowledge(5,400);
  assert.deepEqual(clock.read(10209),{inputMedianMs:100,inputP95Ms:190});
  assert.deepEqual(clock.read(10210),empty);
  clock.record(21,10210);
  clock.acknowledge(21,13211);
  assert.deepEqual(clock.read(13211),empty);
  clock.record(22,13220);
  clock.reset();
  clock.acknowledge(22,13230);
  assert.deepEqual(clock.read(13230),empty);
});

test('unreliable probes count only local requests, with one result per request even for late echoes',()=>{
  const wire=[];
  const pulse=new Pulse({readyState:'open',bufferedAmount:0,send:m=>wire.push(m)});
  pulse.tick(0);
  pulse.tick(999);
  pulse.tick(1000);
  assert.deepEqual(wire,['?1','?2']);
  pulse.receive('!2',1025);
  pulse.receive('!2',1030);
  pulse.receive('!900',1100);
  pulse.receive('!01',1200);
  pulse.tick(2000); // First request timed out. Third request now outstanding.
  pulse.receive('!1',2020);
  assert.deepEqual(pulse.report(2020),{probes:2,missedProbes:1});
  pulse.receive('!3',4001); // The echo beat the local timeout callback.
  pulse.tick(4002);
  assert.deepEqual(pulse.report(4002),{probes:3,missedProbes:2});
  pulse.tick(9000); // A suspended local timer should not imply a network miss.
  assert.deepEqual(pulse.report(9000),{probes:3,missedProbes:2});
  assert.deepEqual(pulse.report(34001),{probes:0,missedProbes:0});
});

test('hidden tabs, failed sends and local backpressure do not inflate probe loss',t=>{
  const document={hidden:false};
  replaceGlobal(t,'document',document);
  const sent=[];
  const dc={readyState:'open',bufferedAmount:0,send:m=>sent.push(m)};
  const pulse=new Pulse(dc);
  pulse.tick(0);
  document.hidden=true;
  pulse.tick(2100);
  document.hidden=false;
  dc.bufferedAmount=129;
  pulse.tick(3100);
  dc.bufferedAmount=0;
  dc.readyState='closed';
  pulse.tick(4100);
  dc.readyState='open';
  const send=dc.send;
  dc.send=()=>{throw Error('closed during send')};
  pulse.tick(5100);
  dc.send=send;
  pulse.tick(7200);
  assert.deepEqual(pulse.report(7200),{probes:0,missedProbes:0});
  for(const data of ['?0','?0003','?1234567890','?3 ',4,null,'unknown'])pulse.receive(data,7300);
  pulse.receive('?45',7300);
  pulse.receive('?46',7301);
  pulse.receive('?47',7500);
  assert.deepEqual(sent.filter(m=>m.startsWith('!')),['!45','!47']);
  assert.deepEqual(pulse.report(7500),{probes:0,missedProbes:0});
});

function link(t,side='peer') {
  const clock={now:0};
  t.mock.method(performance,'now',()=>clock.now);
  const secret=()=>randomBytes(32).toString('base64url');
  const info={role:'guest',room:randomUUID(),invite:secret(),key:secret()};
  const ch=new Channel(info,side,()=>{},()=>{});
  ch.id=ch.peerId=randomUUID();
  ch.connected=ch.playing=true;
  t.after(()=>ch.stop());
  return {ch,clock};
}

test('coalescing does not erase local input timing, and welcome and rematch reset it',async t=>{
  const {ch,clock}=link(t);
  replaceGlobal(t,'location',{href:'https://match.test/?private=play'});
  const transport=new MatchTransport();
  await nextTurn();
  transport.channel=ch;
  const input=seq=>transport.send(JSON.stringify({type:'input',seq,input:{forward:1}}));
  for (const boundary of ['restart','welcome']) {
    clock.now=0;
    input(1);
    clock.now=50;
    input(2);
    clock.now=100;
    transport.deliver({type:'state',ack:2});
    const {inputMedianMs,inputP95Ms,coalescedInputs}=transport.diagnostics();
    assert.equal(inputMedianMs,50);
    assert.equal(inputP95Ms,100);
    assert.ok(coalescedInputs>=1);
    input(3);
    transport.deliver({type:boundary});
    transport.deliver({type:'state',ack:3});
    assert.equal(transport.diagnostics().inputP95Ms,undefined);
  }
});

// Keep the browser timer dormant. Only the actual send/flush microtask and
// explicit calls to poll can drive this mock relay Worker.
async function dispatch(t,side) {
  const {ch,clock}=link(t,side);
  const sent=[];
  t.mock.method(globalThis,'setInterval',()=>({}));
  ch.io={
    async run(body,list){
      sent.push({at:clock.now,packets:list.map(([, ,p])=>p)});
      return {result:{ack:body.seq,seq:sent.length},decoded:[]};
    },
    close(){},
  };
  ch.start();
  await nextTurn();
  assert.equal(sent.length,1);
  return {ch,clock,sent};
}

test('input edges leave ahead of the regular relay poll but tracking a held trigger does not flood it',async t=>{
  const {ch,clock,sent}=await dispatch(t,'peer');
  const input=(seq,controls)=>ch.send(ch.id,{type:'input',seq,input:controls});
  clock.now=9;
  input(1,{fire:true});
  await nextTurn();
  assert.equal(sent.length,1);
  clock.now=10;
  await ch.poll();
  clock.now=21;
  input(2,{fire:true,yaw:.2});
  await nextTurn();
  assert.equal(sent.length,2);
  input(3,{fire:false});
  input(4,{buy:'defusal_kit'});
  await nextTurn();
  assert.deepEqual(sent.map(x=>x.at),[0,10,21]);
  assert.deepEqual(sent[2].packets.map(p=>p.seq),[2,3,4]);
  clock.now=35;
  input(5,{weapon:'combat_knife'});
  await nextTurn();
  assert.equal(sent.at(-1).at,35);
});

test('host snapshots trigger a timely exchange without timer ticks or redundant polling',async t=>{
  const {ch,clock,sent}=await dispatch(t,'host');
  clock.now=50;
  ch.send(ch.id,{type:'state',tick:3,status:'playing'});
  await nextTurn();
  clock.now=100;
  await ch.poll();
  assert.equal(sent.length,2);
  ch.send(ch.id,{type:'state',tick:6,status:'playing'});
  await nextTurn();
  assert.deepEqual(sent.map(entry=>entry.at),[0,50,100]);
  assert.equal(sent[2].packets[0].tick,6);
});

test('outage retries stay bounded despite control traffic and clear on the next successful exchange',async t=>{
  const {ch,clock}=link(t);
  let offline=true;
  const requests=[];
  t.mock.method(globalThis,'fetch',async(path,options)=>{
    requests.push({path,priority:options.priority,credentials:options.credentials});
    if(offline) throw Error('offline');
    return Response.json({ack:JSON.parse(options.body).seq,seq:1,data:''});
  });
  for(const delay of [30,60,120,240,480,900,900]){
    const count=requests.length;
    await ch.poll();
    assert.equal(requests.length,count+1);
    clock.now+=delay-1;
    ch.send(ch.id,{type:'lobby',ready:true});
    await ch.poll();
    assert.equal(requests.length,count+1);
    clock.now++;
  }
  offline=false;
  await ch.poll();
  assert.equal(ch.pending.length,0);
  const {recentFailures,recentRequests}=ch.diagnostics();
  assert.deepEqual([recentFailures,recentRequests],[7,8]);
  for(const req of requests)assert.deepEqual(req,{path:'/wire',priority:'high',credentials:'same-origin'});
  clock.now+=72;
  await ch.poll();
  assert.equal(requests.length,9);
  clock.now+=30000;
  assert.equal(ch.diagnostics().recentFailures,0);
  assert.equal(ch.diagnostics().recentRequests,0);
});

test('only four relay requests can overlap and a late failure cannot interrupt a newer success',async t=>{
  const {ch,clock}=link(t);
  const backlog=[];
  t.mock.method(globalThis,'fetch',()=>new Promise((resolve,reject)=>{
    backlog.push({succeed:()=>resolve(Response.json({seq:1,ack:0,data:''})),fail:()=>reject(Error('late failure'))});
  }));
  const jobs=[];
  for(let i=0;i<5;i++){
    clock.now=i*75;
    jobs.push(ch.poll());
  }
  assert.equal(backlog.length,4);
  backlog[1].succeed();
  await jobs[1];
  clock.now+=5;
  backlog[0].fail();
  await jobs[0];
  jobs.push(ch.poll());
  assert.equal(backlog.length,5);
  for(const job of backlog.slice(2))job.succeed();
  await Promise.all(jobs);
  assert.equal(ch.diagnostics().recentRequests,5);
  assert.equal(ch.diagnostics().recentFailures,1);
});

test('host can release a pending screen request and regain it on visibility change',async()=>{
  const requests=[],states=[],released=[];
  const update=screenGuard({request(kind) {
    assert.equal(kind,'screen');
    return new Promise(resolve=>requests.push(resolve));
  }},state=>states.push(state));
  const lock=index=>Object.assign(new EventTarget(),{
    async release(){released.push(index);this.dispatchEvent(new Event('release'))},
  });
  const pending=update(true,true);
  await update(true,false);
  requests.shift()(lock(1));
  await pending;
  assert.deepEqual(released,[1]);
  assert.deepEqual(states,['paused']);
  const retry=update(true,true);
  await update(true,true);
  assert.equal(requests.length,1);
  const active=lock(2);
  requests.shift()(active);
  await retry;
  assert.equal(states.at(-1),'active');
  active.dispatchEvent(new Event('release'));
  assert.equal(states.at(-1),'paused');
  const resume=update(true,true);
  requests.shift()(lock(3));
  await resume;
  await update(false,true);
  assert.deepEqual(released,[1,3]);
  assert.equal(states.at(-1),'off');
});

test('screen lock denial is visible and retryable without blocking room creation',async()=>{
  const states=[];
  const update=screenGuard({async request(){throw Error('denied')}},state=>states.push(state));
  await update(true,true);
  await update(false,true);
  await update(true,true);
  assert.deepEqual(states,['denied','off','denied']);
});
