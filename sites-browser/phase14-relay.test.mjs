import test from 'node:test';
import assert from 'node:assert/strict';
import {hostCheck,relay} from '../sites-relay/relay.js';
import {RelayTiming} from './quality.js';
import {api} from './bridge.js';

test('a preflight accepts only two exact same-origin sample sizes and never echoes bytes',async()=>{
  const origin='https://test.invalid';
  async function send(body,status,extra={},path='/host-check'){
    const response=await hostCheck(new Request(origin+path,{method:'POST',duplex:'half',headers:{
      Origin:origin,'Content-Type':'application/octet-stream',...extra},body}));
    assert.equal(response.status,status);
    assert.equal(await response.text(),status===204?'':'{}');
    assert.match(response.headers.get('cache-control'),/no-store/);
  }
  const bytes=new Uint8Array(128*1024);
  await send(new Uint8Array(),204);
  await send(bytes,204);
  await send(bytes,403,{Origin:'https://elsewhere.invalid'});
  await send(bytes,415,{'Content-Type':'text/plain'});
  await send(bytes,404,{},'/host-check?extra');
  await send(bytes.slice(1),400);
  await send(bytes,413,{'Content-Length':String(bytes.length+1)});
  await send(new ReadableStream({start(c){c.enqueue(bytes);c.enqueue(bytes.slice(1));c.close()}}),413);
  assert.equal((await hostCheck(new Request(origin+'/host-check'))).status,405);
});

test('relay diagnostics are bounded, numeric and independent of the end-to-end ACK',async t=>{
  const m={relayRequests:0,relayBytes:0};
  const origin='https://test.invalid';
  const request=new Request(origin+'/wire',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'});
  const response=await relay(request,{});
  assert.match(response.headers.get('server-timing'),/^relay;dur=\d+$/);
  t.mock.method(globalThis,'fetch',async()=>Response.json({connected:true},{headers:{'Server-Timing':'edge;dur=3, relay;dur=18'}}));
  await api({op:'test'},false,m);
  assert.equal(m.serviceMs,18);
  assert.ok(m.httpMs>=0);
  const f=new RelayTiming();
  for(let i=1;i<=100;i++)f.record(i,i,{httpMs:i+10,serviceMs:20});
  assert.deepEqual(f.read(101),{samples:100,queueP95Ms:95,httpP95Ms:105,serviceP95Ms:20});
  assert.equal(f.read(10100),undefined);
  for(let i=0;i<700;i++)f.record(10101,undefined,{httpMs:182,serviceMs:'http://test.invalid'});
  const last=f.read(10102);
  assert.equal(last.samples,512);
  assert.equal(last.queueP95Ms,undefined);
  assert.equal(last.serviceP95Ms,undefined);
  assert.equal(f.cadence(true,true,10103),48);
  f.reset();
  assert.equal(f.read(10103),undefined);
  f.record(10104,10,{httpMs:80,serviceMs:0});
  assert.equal(f.cadence(true,true,10105),30);
  assert.equal(f.cadence(false,true,10105),37);
  assert.equal(f.cadence(false,false,10105),50);
  assert.equal(f.cadence(false,false,14000),72);
  f.record(14001,10,{httpMs:131});
  assert.equal(f.cadence(true,true,14002),35);
  f.record(14003,10,{httpMs:560});
  assert.ok(f.cadence(true,true,14004)>50);
  assert.ok(f.cadence(true,true,14004)<=72);
});
