import test from 'node:test';
import assert from 'node:assert/strict';
import {measureHost,hostChecks,recommendHost} from './host-check.js';

test('preflight samples one same-origin synthetic upload after warmup and three short probes',async()=>{
  let now=0;
  const durations=[500,19,24,15,200];
  const result=await measureHost({now:()=>now,request:async (url,options)=>{
    assert.equal(url,'/host-check');
    assert.equal(options.method,'POST');
    assert.equal(options.mode,'same-origin');
    assert.equal(options.credentials,'same-origin');
    assert.equal(options.referrerPolicy,'no-referrer');
    assert.equal(options.redirect,'error');
    assert.equal(options.cache,'no-store');
    assert.equal(options.headers['Content-Type'],'application/octet-stream');
    assert.equal(options.body.byteLength,durations.length===1 ? 131072 : 0);
    if(options.body.length)assert.ok(options.body.some(Boolean));
    now+=durations.shift();
    return {status:204};
  }});
  assert.deepEqual(durations,[]);
  assert.deepEqual(result,{rtt:19,jitter:9,kbps:5243});
});

test('preflight rejects unexpected HTTP responses and cancels stuck requests',async()=>{
  await assert.rejects(measureHost({request:async()=>({status:200})}),/unavailable/);
  await assert.rejects(measureHost({timeout:15,request:(_,options)=>new Promise((resolve,reject)=>{
    options.signal.addEventListener('abort',()=>reject(options.signal.reason));
  })}),{name:'AbortError'});
});

const home={slot:0,rtt:32,jitter:5,kbps:7500};
const away={slot:4,rtt:26,jitter:1,kbps:7500};

test('private readings keep trusted slots, bound values and remove expired and departed players',()=>{
  const history=[];
  const checks=hostChecks(rows=>history.push(rows));
  for(const bad of [null,{}, {rtt:'4'}, {rtt:-1},{rtt:Infinity},{jitter:10001},{kbps:0},{kbps:1e12}])
    checks.submit(0,bad===null || !Object.keys(bad).length ? bad : {...home,...bad},10);
  for(const slot of [null,undefined,-1,1.5,10])checks.submit(slot,away,500);
  assert.equal(history.length,0);
  checks.submit(4,{...away,slot:0,name:'private',url:'private',rtt:25.9,jitter:1.35,kbps:7499.9},1000);
  checks.submit(4,home,10999);
  assert.deepEqual(history,[[away]]);
  checks.submit(0,home,20000);
  assert.deepEqual(history.at(-1),[home,away]);
  checks.expire(120999);
  assert.equal(history.length,2);
  checks.expire(121000);
  assert.deepEqual(history.at(-1),[home]);
  checks.submit(4,away,121001);
  checks.forget(4);
  assert.deepEqual(history.at(-1),[home]);
  checks.clear();
  assert.deepEqual(history.at(-1),[]);
});

test('the recommendation prefers sufficient upload, consistent RTT and the current host in a close call',()=>{
  assert.equal(recommendHost([],3000),null);
  assert.equal(recommendHost([home,home,{...away,slot:11}],3000),null);
  assert.equal(recommendHost([home,away],0),null);
  assert.equal(recommendHost([home,away],8000),null);
  assert.equal(recommendHost([away,home],3000),0);
  assert.equal(recommendHost([{...home,kbps:2999},away],3000),4);
  assert.equal(recommendHost([{...home,rtt:1,jitter:18},away],3000),0);
  assert.equal(recommendHost([{...home,rtt:1,jitter:35},away],3000),4);
  assert.equal(recommendHost([{...home,kbps:3000},away],3000),4);
  assert.equal(recommendHost([{...away,slot:6},away],3000),4);
});
