import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {api} from './bridge.js';
import {HostRelay} from './relay-batch.js';
import {UploadWindow} from './quality.js';

const key=()=>randomBytes(32).toString('base64url');
const message=({seq})=>({seq,ack:seq,data:'',connected:true});
function setup(t,reply=body=>Response.json({items:body.items.map(message)})){
  const requests=[];
  let received=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'/wire');
    const body=JSON.parse(options.body);
    requests.push(body);
    const response=reply(body);
    received+=(await response.clone().text()).length;
    return response;
  });
  const relay=new HostRelay(api,()=>10);
  const host={room:randomUUID(),key:key()};
  const links=Array.from({length:10},(_,i)=>({
    role:i===9?'spectator':'guest'+(i+1),invite:key(),stats:{relayBytes:0,relayUploaded:0,relayRequests:0},
    upload:new UploadWindow()
  }));
  function send(index,seq=index+1,data='encoded'){
    const {role,invite,stats,upload}=links[index];
    return relay.exchange({...host,op:'x',side:'host',freshOnly:true,role,invite,seq,ack:0,data},stats,upload);
  }
  return {requests,relay,send,links,received:()=>received};
}

test('ten active channels share one request with exact upload and download accounting',async t=>{
  const {requests,relay,send,links,received}=setup(t);
  const values=await Promise.all(links.map((_,i)=>send(i)));
  assert.equal(requests.length,1);
  assert.equal(requests[0].op,'batch');
  assert.deepEqual(values.map(row=>row.ack),[1,2,3,4,5,6,7,8,9,10]);
  assert.equal(relay.items,10);
  const bytes=JSON.stringify(requests[0]).length;
  assert.equal(links.reduce((n,l)=>n+l.upload.total,0),bytes);
  assert.equal(links.reduce((n,l)=>n+l.stats.relayBytes,0),bytes+received());
});

test('a denied seat does not poison siblings or count as an unavailable endpoint',async t=>{
  const {send,relay}=setup(t,body=>Response.json({items:[null,message(body.items[1])]}));
  const [a,b]=await Promise.allSettled([send(0),send(2)]);
  assert.equal(a.reason.status,403);
  assert.equal(b.value.ack,3);
  assert.equal(relay.disabled,false);
});

test('a previous release rejects batch with 400 and retries the individual exchanges once',async t=>{
  const {send,requests,relay}=setup(t,b=>b.op==='batch'?Response.json({},{status:400}):Response.json(message(b)));
  assert.equal((await Promise.all([send(0),send(1)]))[1].ack,2);
  assert.equal(relay.disabled,true);
  await send(3);
  assert.deepEqual(requests.map(r=>r.op),['batch','x','x','x']);
});

test('no request fan-out on network failure or incomplete batch response',async t=>{
  const {send,requests}=setup(t,body=>body.items[0].seq===1?
    Response.json({},{status:503}):Response.json({items:[]}));
  for(const n of [1,3]){
    const rows=await Promise.allSettled([send(0,n),send(1,n+1)]);
    assert.ok(rows.every(r=>r.status==='rejected'));
  }
  assert.equal(requests.length,2);
});

test('sustained batch failure returns to individual mailboxes before probing groups again',async t=>{
  let now=100,unavailable=true;
  t.mock.method(performance,'now',()=>now);
  const {send,requests,relay}=setup(t,b=>{
    if(b.op==='x')return Response.json(message(b));
    if(unavailable)return Response.json({},{status:503});
    return Response.json({items:b.items.map(message)});
  });
  for(let i=1;i<=3;i++){
    const rows=await Promise.allSettled([send(0,i),send(1,i)]);
    assert.ok(rows.every(row=>row.status==='rejected'));
  }
  assert.equal(requests.length,3);
  assert.equal(relay.enabled(),false);
  assert.equal((await send(0,4)).ack,4);
  now+=10001;
  unavailable=false;
  const results=await Promise.all([send(0,5),send(1,5)]);
  assert.equal(results[1].ack,5);
  assert.deepEqual(requests.map(req=>req.op),['batch','batch','batch','x','batch']);
});

test('slow host batches share a dispatch budget and never block stuck-link retries',async t=>{
  let now=0;
  const finish=[];
  t.mock.method(performance,'now',()=>now);
  const host=new HostRelay(async(body,_,meter)=>{
    meter.relayUploaded=JSON.stringify(body).length;
    const items=body.items.map(message);
    meter.relayBytes=meter.relayUploaded+JSON.stringify({items}).length;
    await new Promise(done=>finish.push(done));
    return {items};
  },()=>2);
  const send=i=>host.exchange({room:'room',key:'host',role:'guest'+i,invite:'seat'+i,seq:1,ack:0,data:''},
    {relayBytes:0,relayRequests:0,relayUploaded:0},new UploadWindow());
  const jobs=[];
  for(let i=0;i<4;i++){
    now=i*50;
    assert.equal(host.busy(now),false);
    jobs.push(send(1));
    assert.equal(host.busy(now),false);
    jobs.push(send(2));
    assert.equal(host.inFlight,i+1);
    if(i>0)assert.equal(host.busy(now+25),true);
  }
  assert.equal(host.busy(now+65),true);
  assert.equal(host.busy(now+351),false);
  finish[1]();
  await jobs[2];
  assert.equal(host.busy(now+65),false);
  for(const done of finish)done();
  await Promise.all(jobs);
  assert.equal(host.inFlight,0);
});

test('batch splits before 200 KiB and never repeats a seat or waits on an absent one',async t=>{
  const {send,requests}=setup(t,b=>Response.json(b.op==='batch'?{items:b.items.map(message)}:message(b)));
  const values=await Promise.all([0,1,2,3,4,4].map((i,n)=>send(i,n+1,'a'.repeat(64000))));
  assert.equal(values.length,6);
  assert.equal(requests.length,3);
  for(const b of requests){
    assert.ok(JSON.stringify(b).length<=200*1024);
    if(b.items)assert.equal(new Set(b.items.map(item=>item.role)).size,b.items.length);
  }
  assert.equal((await send(9)).ack,10);
  assert.equal(requests.at(-1).op,'x');
});
