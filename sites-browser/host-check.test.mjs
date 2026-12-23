import test from 'node:test';
import assert from 'node:assert/strict';
import {measureHost,hostChecks,recommendHost,hostRoutes} from './host-check.js';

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

const playing=(...slots)=>[0,...slots].map(slot=>({slot,connected:true}));
const link=(slot,props={})=>({slot,peerRoute:'Direct',health:'good',rttMs:55,jitterMs:6,
  lastSeenMs:30,directStatus:'connected',...props});
const viaSites=slot=>link(slot,{peerRoute:'Sites',health:'weak',rttMs:760,directStatus:'waiting'});
const active=playing(1,2,3,4);
function collect(monitor,paths,frames=6,enabled=true,players=active) {
  let result;
  for(let time=0;time<frames*1000;time+=1000)result=monitor.sample(players,paths,enabled,time);
  return result;
}

test('full healthy coverage outweighs synthetic scores and never waives upload or host consent',()=>{
  const h=hostRoutes();
  const paths=[link(1),link(2),link(3),link(4,{address:'private',token:'private'}),link(5),link(99)];
  const measured=collect(h,paths,4);
  assert.deepEqual(measured,{state:'direct',direct:[1,2,3,4],relay:0,total:4});
  const worse={...home,rtt:130,jitter:11};
  assert.equal(recommendHost([worse,away],4000),4);
  assert.equal(recommendHost([worse,away],4000,measured),0);
  assert.equal(recommendHost([{...worse,kbps:3999},away],4000,measured),4);
  assert.equal(recommendHost([away,{...away,slot:3}],4000,measured),null);
  const partial=h.sample(active,paths.slice(0,3),true,4000);
  assert.deepEqual(partial.direct,[1,2,3]);
  const moderate={...home,rtt:55};
  assert.equal(recommendHost([moderate,away],4000),4);
  assert.equal(recommendHost([moderate,away],4000,partial),0);
  assert.equal(recommendHost([worse,away],4000,partial),4);
});

test('sustained relay majority favors testing a comparable volunteer on one proven Direct path',()=>{
  const paths=[viaSites(1),viaSites(2),viaSites(3),link(4)];
  const h=hostRoutes();
  const early=collect(h,paths,5);
  assert.equal(early.state,'mixed');
  assert.equal(recommendHost([home,away],4000,early),0);
  const measured=h.sample(active,paths,true,5000);
  assert.deepEqual(measured,{state:'relay',direct:[4],relay:3,total:4});
  assert.equal(recommendHost([home,away],4000,measured),4);
  assert.equal(recommendHost([home,{...away,kbps:3000}],4000,measured),0);
  assert.equal(recommendHost([home,{...away,rtt:80}],4000,measured),0);
  assert.equal(recommendHost([home,{...away,slot:2}],4000,measured),0);
  const disabled=h.sample(active,paths,false,6000);
  assert.deepEqual(disabled,{state:'sites-only',direct:[],relay:0,total:4});
  assert.equal(recommendHost([home,away],4000,disabled),0);
  const off=collect(hostRoutes(),paths.map(p=>({...p,directStatus:'off'})));
  assert.deepEqual(off,disabled);
});

test('route evidence ignores duplicate renders, absent guests, stale RTT and interrupted samples',()=>{
  const h=hostRoutes(),paths=active.slice(1).map(p=>link(p.slot));
  for(let i=0;i<50;i++)assert.equal(h.sample(active,paths,true,i).state,'checking');
  for(let time=1000;time<=3000;time+=1000)h.sample(active,paths,true,time);
  assert.deepEqual(h.sample(playing(1,3,4),paths,true,4000).direct,[1,3,4]);
  assert.deepEqual(h.sample(active,paths,true,5000).direct,[1,3,4]);
  const degraded=[link(1,{lastSeenMs:1600}),link(2),link(3,{rttMs:undefined}),link(4,{jitterMs:80})];
  assert.deepEqual(h.sample(active,degraded,true,6000).direct,[]);
  assert.equal(h.sample(active,paths,true,9500).state,'checking');
  h.clear();
  assert.equal(h.sample(active,paths,true,10000).state,'checking');
  assert.equal(h.sample(playing(),[],true,11000).total,0);
});

test('recent route churn and high jitter do not count as stable Direct',()=>{
  const paths=[link(1,{rttMs:160}),link(2,{jitterMs:41}),link(3,{health:'weak'}),link(4)];
  const h=hostRoutes();
  let seen;
  for(let i=0;i<12;i++){
    seen=h.sample(active,paths.map(p=>p.slot===4 && i%2===0?viaSites(4):p),true,i*1000);
  }
  assert.deepEqual(seen,{state:'mixed',direct:[],relay:0,total:4});
  for(let i=12;i<24;i++)seen=h.sample(active,paths,true,i*1000);
  assert.deepEqual(seen.direct,[4]);
});
