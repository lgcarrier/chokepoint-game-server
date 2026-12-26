import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {BrowserRoom,Channel} from './bridge.js';

test('A stalled guest renewal cannot block the host or invalidate another slot',async t=>{
  const prior=globalThis.Worker;
  globalThis.Worker=class {terminate(){}};
  t.after(()=>{if (prior===undefined) delete globalThis.Worker; else globalThis.Worker=prior});
  // Exercise the real Worker message queue and registration code without
  // starting background mailbox polling or contacting any network.
  t.mock.method(Channel.prototype,'start',()=>{});
  const secret=n=>Buffer.alloc(32,n).toString('base64url');
  const pending=Promise.withResolvers();
  const offers=[];
  t.mock.method(globalThis,'fetch',async(path,{body})=>{
    const {role,invite,op}=JSON.parse(body);
    assert.equal(path,'/wire');
    assert.equal(op,'offer');
    offers.push(role);
    if (role==='guest1' && invite===secret(3)) return pending.promise;
    return Response.json({});
  });
  const packets=[],failures=[];
  const room=new BrowserRoom({
    deliver:packet=>packets.push(packet),
    reject:code=>failures.push(code),
    closed:()=>failures.push('closed'),
  },false);
  const emit=packet=>room.worker.onmessage({data:{id:'host',type:'message',packet}});
  const welcome={type:'welcome',room:randomUUID(),slot:0,format:{ops:2,mrc:1,bots:true},
    invites:[{slot:1,invite:secret(1)},{slot:2,invite:secret(2)}]};
  emit(welcome);
  await nextTurn();
  assert.deepEqual(packets.splice(0),[welcome]);
  assert.deepEqual(offers.splice(0).sort(),['guest1','guest2']);

  emit({type:'invite',slot:1,invite:secret(3),expiresInMs:300000});
  await nextTurn();
  assert.deepEqual(offers,['guest1']);
  const state={type:'state',status:'playing',tick:120};
  const other={type:'invite',slot:2,invite:secret(4),expiresInMs:300000};
  emit(state);
  emit(other);
  await nextTurn();
  const duringStall=packets.splice(0);
  const renewals=offers.slice();
  // A terminal response completes the request deterministically without
  // sleeping through transient-error retries.
  pending.resolve(new Response(null,{status:403}));
  await nextTurn();
  assert.deepEqual(duringStall.filter(p=>p.type==='state'),[state]);
  assert.deepEqual(duringStall.filter(p=>p.type==='invite'),[other]);
  assert.deepEqual(renewals,['guest1','guest2']);
  assert.deepEqual(failures,[]);
  assert.deepEqual(packets.splice(0),[{type:'invite',slot:1,failed:true}]);

  const next={...state,tick:123};
  emit(next);
  await nextTurn();
  assert.deepEqual(packets,[next]);
  assert.deepEqual(failures,[]);
});

test('the latest seat registration wins, expires on the original clock and retires a lost mailbox',async t=>{
  const prior=globalThis.Worker;
  globalThis.Worker=class {terminate(){}};
  t.after(()=>{if(prior===undefined)delete globalThis.Worker;else globalThis.Worker=prior});
  t.mock.method(Channel.prototype,'start',()=>{});
  let time=100;
  t.mock.method(performance,'now',()=>time);
  const a=Promise.withResolvers(),b=Promise.withResolvers(),packets=[],requests=[];
  const key=n=>Buffer.alloc(32,n).toString('base64url');
  t.mock.method(globalThis,'fetch',async(path,{body})=>{
    const {invite}=JSON.parse(body);
    requests.push(invite);
    return invite===key(1)?a.promise:b.promise;
  });
  const room=new BrowserRoom({deliver:p=>packets.push(p),reject:assert.fail,closed:assert.fail},false);
  const emit=packet=>room.worker.onmessage({data:{id:'host',type:'message',packet}});
  const issue=n=>emit({type:'invite',slot:2,invite:key(n),expiresInMs:3000});
  emit({type:'welcome',room:randomUUID(),format:{ops:2,mrc:2,bots:true},invites:[]});
  await nextTurn();
  packets.length=0;
  issue(1);
  await nextTurn();
  time=150;
  issue(2);
  issue(3);
  time=250;
  a.resolve(Response.json({}));
  await nextTurn();
  assert.equal(packets.length,0);
  assert.deepEqual(requests,[key(1),key(3)]);
  time=550;
  b.resolve(Response.json({}));
  await nextTurn();
  assert.deepEqual(packets.splice(0),[{type:'invite',slot:2,invite:key(3),expiresInMs:2600}]);
  time+=61_000;
  await room.channels.get('guest2').poll();
  assert.deepEqual(packets,[{type:'invite',slot:2,failed:true}]);
});

test('a terminal host packet closes the transport even if the simulation stops before its close event',async t=>{
  const prior=globalThis.Worker;
  const events=[];
  globalThis.Worker=class {terminate(){events.push('stopped')}};
  t.after(()=>{if(prior===undefined)delete globalThis.Worker;else globalThis.Worker=prior});
  const room=new BrowserRoom({deliver:p=>events.push(p.reason),closed:()=>events.push('closed'),reject:assert.fail},false);
  room.worker.onmessage({data:{id:'host',type:'message',packet:{type:'closed',reason:'cancelled'}}});
  await nextTurn();
  assert.deepEqual(events,['stopped','cancelled','closed']);
});
