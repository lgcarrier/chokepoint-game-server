import test from 'node:test';
import assert from 'node:assert/strict';
import {InputClock} from './quality.js';
import {MatchTransport} from './bridge.js';

test('guest transport tags each input before fallback and resets summaries on rejoin and rematch',async t=>{
  const before=Object.getOwnPropertyDescriptor(globalThis,'location');
  Object.defineProperty(globalThis,'location',{configurable:true,value:{href:'https://test.invalid/?private=play'}});
  t.after(()=>{
    if(before)Object.defineProperty(globalThis,'location',before);
    else delete globalThis.location;
  });
  let time=0;
  t.mock.method(performance,'now',()=>time);
  const socket=new MatchTransport();
  await Promise.resolve();
  socket.channel={direct:true,send(){}};
  function input(seq){socket.send(JSON.stringify({type:'input',seq,input:{forward:1}}))}
  const ack=ack=>socket.deliver({type:'state',ack});
  input(1);
  socket.channel.direct=false;
  time=200;
  input(2);
  time=450;
  ack(2);
  const report=socket.inputReport();
  assert.equal(report.routeChanges,1);
  assert.deepEqual(report.routes.map(p=>[p.route,p.ackP95Ms]),[['Direct',450],['Sites',250]]);
  for(const type of ['welcome','restart']){
    input(3);
    socket.deliver({type});
    ack(3);
    assert.deepEqual(socket.inputReport().routes,[]);
  }
});

test('guest report separates sampled routes while F6 retains a rolling input window',()=>{
  const c=new InputClock();
  c.record(1,0,'Direct');
  c.record(2,30,'Direct');
  c.record(3,60,'Sites');
  c.acknowledge(3,100);
  c.acknowledge(3,110);
  c.acknowledge(1,115);
  c.record(4,120,'Direct');
  c.acknowledge(4,177);
  assert.deepEqual(c.read(180),{inputMedianMs:57,inputP95Ms:100});
  assert.deepEqual(c.read(11000),{inputMedianMs:undefined,inputP95Ms:undefined});
  const report=c.report(11000);
  assert.equal(report.routeChanges,2);
  assert.deepEqual(report.routes,[
    {route:'Direct',sent:3,acked:3,late:0,pending:0,overflow:0,stalls:0,ackP50Ms:70,ackP95Ms:100},
    {route:'Sites',sent:1,acked:1,late:0,pending:0,overflow:0,stalls:0,ackP50Ms:40,ackP95Ms:40},
  ]);
  report.routes[0].sent=200;
  assert.equal(c.report(12000).routes[0].sent,3);
});

test('one continuous stall counts once across fallback and expiry, until real ACK progress',()=>{
  const c=new InputClock();
  c.record(1,0,'Direct');
  c.record(2,10,'Direct');
  assert.equal(c.report(999).routes[0].stalls,0);
  c.record(3,1000,'Sites');
  assert.equal(c.report(1000).routes[0].stalls,1);
  c.acknowledge(0,2000);
  c.record(4,2500,'Sites');
  c.acknowledge(1,3000);
  c.read(3011);
  c.acknowledge(1,3500);
  c.acknowledge(3,4050);
  assert.deepEqual(c.report(4100).routes,[
    {route:'Direct',sent:2,acked:1,late:1,pending:0,overflow:0,stalls:1,ackP50Ms:3000,ackP95Ms:3000},
    {route:'Sites',sent:2,acked:0,late:1,pending:1,overflow:0,stalls:1,ackP50Ms:null,ackP95Ms:null},
  ]);
  c.acknowledge(4,4200);
  c.record(5,4800,'Sites');
  c.acknowledge(5,6200);
  const last=c.report(30000).routes[1];
  assert.equal(last.stalls,2);
  assert.equal(last.ackP95Ms,1700);
  assert.equal(last.sent,last.acked+last.pending+last.late+last.overflow);
});

test('stalled input timing survives a prolonged gap with bounded memory and no double counting',()=>{
  const c=new InputClock();
  for(let i=1;i<=3600;i++){
    c.record(i,i*17,'Sites');
    c.acknowledge(0,i*17);
    assert.ok(c.pending.length<=180);
  }
  const end=3600*17+3001;
  const entry=c.report(end).routes[0];
  assert.equal(entry.stalls,1);
  assert.equal(entry.late,3600);
  assert.equal(entry.overflow,0);
  assert.equal(entry.pending,0);
  c.acknowledge(3600,end+1);
  assert.deepEqual(c.report(end+2).routes[0],entry);
});

test('overflow and rematch reset cannot retain arbitrary names or stale route data',()=>{
  const c=new InputClock();
  c.record(1,20,'sensitive');
  c.record(2,21,'Host');
  c.acknowledge(2,22);
  assert.deepEqual(c.report(22).routes,[]);
  for(let i=3;i<303;i++)c.record(i,25,'Direct');
  c.acknowledge(302,50);
  const r=c.report(100);
  assert.equal(r.routes[0].overflow,60);
  assert.equal(r.routes[0].acked,240);
  assert.doesNotMatch(JSON.stringify(r),/sensitive|Host|token|seq|room|name|invite|bins/);
  c.reset();
  assert.deepEqual(c.report(120),{version:1,elapsedSeconds:0,routeChanges:0,stallMs:1000,expiryMs:3000,routes:[]});
});
