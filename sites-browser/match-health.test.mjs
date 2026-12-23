import test from 'node:test';
import assert from 'node:assert/strict';
import {connectionCheck,hostMonitor,lobbyLinks} from './match-health.js';

const link={slot:3,health:'good',peerRoute:'Direct',rttMs:43.3,uploadBps:901,invite:'sensitive',room:'private'};
test('only bounded route summaries reach the lobby',()=>{
  const list=lobbyLinks([null,{slot:0},link,{...link,slot:10},link,{...link,slot:1,peerRoute:'unknown'}]);
  assert.deepEqual(list,[{slot:3,health:'good',peerRoute:'Direct',rttMs:43}]);
  assert.equal(connectionCheck(list,1),'good');
  assert.equal(connectionCheck(list,2),'checking');
  assert.equal(connectionCheck([],0),'waiting');
  assert.equal(connectionCheck(lobbyLinks([{...link,rttMs:null}]),1),'checking');
  assert.equal(connectionCheck(lobbyLinks([{...link,health:'weak'}]),1),'weak');
  assert.equal(connectionCheck(lobbyLinks([{...link,health:'stalled'}]),1),'stalled');
});
test('sample sustained pressure, expire alerts and keep only anonymous slot summaries',()=>{
  const m=hostMonitor();
  const ok={status:'playing',serverHz:60,stepP99Ms:1.25,room:'private'};
  const info={peers:[link],uploadBps:5000,token:'sensitive'};
  const bad={...ok,stepP99Ms:22};
  for(let i=0;i<3;i++)assert.equal(m.sample(info,bad,10,i*1000),i===2?'host':'');
  assert.equal(m.sample(info,ok,10,3000),'');
  assert.equal(m.sample(info,ok,10,3100),'');
  m.sample({peers:[],uploadBps:1000},ok,10,4000);
  const mixed={peers:[{...link,peerRoute:'Sites',health:'weak',rttMs:250}],uploadBps:9000};
  for(let i=5;i<8;i++)assert.equal(m.sample(mixed,ok,10,i*1000),i===7?'link':'');
  const r=m.report();
  assert.equal(r.samples,8);
  assert.equal(r.worstStepP99Ms,22);
  assert.equal(r.peakUploadBytesPerSec,9000);
  assert.equal(r.meanUploadBytesPerSec,6000);
  assert.deepEqual(r.peers,[{slot:3,directSamples:4,relaySamples:3,routeChanges:1,observedReturns:1,
    weakSamples:3,stalledSamples:0,rttP95MsCappedAt1000:250,peakUploadBytesPerSec:901}]);
  assert.doesNotMatch(JSON.stringify(r),/sensitive|private/);
  assert.equal(m.sample(mixed,ok,10,15000),'');
});
