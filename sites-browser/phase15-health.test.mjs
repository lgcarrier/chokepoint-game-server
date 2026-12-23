import test from 'node:test';
import assert from 'node:assert/strict';
import {hostMonitor,inputGate,inputSummary,lobbyLinks} from './match-health.js';

const summary={p95Ms:121,stalls:1,late:4,overflow:2,routeChanges:3};

test('guest summary uses rolling p95, cumulative failure counts and no raw peer data',()=>{
  const info={inputP95Ms:121,room:'hidden',ip:'unneeded'};
  const report={routeChanges:3,routes:[
    {stalls:1,late:1,overflow:0,ackP95Ms:980,invite:'hidden'},
    {stalls:0,late:3,overflow:2,token:'hidden'},
  ]};
  assert.deepEqual(inputSummary(info,report),summary);
  assert.deepEqual(inputSummary({},report),{...summary,p95Ms:null});
  assert.equal(inputSummary(info,{routes:[]}),undefined);
  assert.equal(inputSummary(info,{...report,routeChanges:Infinity}),undefined);
});

test('worker gate binds the slot, restricts fields, throttles reports and permits instant revocation',()=>{
  const deliveries=[];
  const gate=inputGate(5,packet=>deliveries.push(packet));
  const data={...summary,match:1,slot:1,token:'hidden',role:'host',name:'ignored'};
  gate.submit(data,undefined,0);
  gate.submit(data,2,1);
  for(const invalid of [{p95Ms:3001},{p95Ms:-1},{stalls:'1'},{late:1.5},{overflow:Infinity},
      {routeChanges:null},{routeChanges:10_000_001}]){
    gate.submit({...data,...invalid},1,2);
  }
  assert.deepEqual(deliveries,[]);
  gate.submit(data,1,3);
  gate.submit({...data,p95Ms:870},1,300);
  assert.deepEqual(deliveries,[{type:'inputHealth',slot:5,match:1,...summary}]);
  gate.submit({...data,clear:true},1,301);
  gate.submit({...data,clear:true},1,302);
  gate.submit(data,1,303);
  assert.deepEqual(deliveries.slice(1),[{type:'inputHealth',slot:5,match:1,clear:true}]);
  gate.submit({...data,p95Ms:null},1,1500);
  gate.withdraw();
  assert.equal(deliveries[2].p95Ms,null);
  assert.equal(deliveries[3].clear,true);
});

test('local host report contains only fresh voluntary timings and bounded direct counters',()=>{
  const monitor=hostMonitor();
  const peer={slot:7,peerRoute:'Direct',health:'good',rttMs:32,jitterMs:4.1,
    directAttempts:3,directDrops:1,directReconnects:1,
    directValidationFailures:2,directSetupMs:790,directVerifyMs:170,token:'private',name:'player',directPath:'mapped'};
  const state={status:'playing',serverHz:60,stepP99Ms:1};
  monitor.sample({peers:[peer]},state,0,1000);
  const self=now=>monitor.report(now).peers[0];
  assert.equal(self(1000).guestInput,undefined);
  monitor.receive({...summary,slot:7,address:'private'},1100);
  assert.deepEqual(self(2300).guestInput,{...summary,ageMs:1200});
  assert.equal(self(2300).peakJitterMs,4);
  assert.equal(self(2300).directAttempts,3);
  assert.equal(self(2300).directReconnects,1);
  assert.equal(self(2300).directDrops,1);
  assert.equal(self(2300).directValidationFailures,2);
  assert.equal(self(2300).directSetupMs,790);
  assert.equal(self(2300).directVerifyMs,170);
  assert.doesNotMatch(JSON.stringify(self(2300)),/private|name|player|mapped|address|token/);
  assert.deepEqual(lobbyLinks([{...peer,...self(2300)}]),[{slot:7,peerRoute:'Direct',rttMs:32,health:'good'}]);
  assert.equal(Object.hasOwn(self(7600),'guestInput'),false);
  monitor.receive({...summary,slot:7},8200);
  monitor.receive({slot:7,clear:true},8310);
  assert.equal(self(8400).guestInput,undefined);
  monitor.receive({...summary,slot:7},8600);
  monitor.sample({peers:[]},state,0,8950);
  monitor.sample({peers:[peer]},state,0,9950);
  assert.equal(self(10500).guestInput,undefined);
});
