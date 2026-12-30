import {gameBuild,protocol} from '../src/game.mjs';
import assert from 'node:assert/strict';
import {once,on} from 'node:events';
import {request} from 'node:http';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {startServer} from '../src/server.mjs';

const origin='https://invite.example.test';
const host=new URL(origin).host;
async function setup(t,privateOptions,mapId,variant) {
  const server=await startServer({port:0,guestOrigin:origin,privateOptions});
  t.after(()=>server.close());
  const endpoint=server.guestUrl;
  assert.equal(new URL(endpoint).hostname,'127.0.0.1');
  assert.notEqual(server.url,endpoint);
  async function get(path,cookie,body,headers={}) {
    const req=request(endpoint+path,{method:body?'POST':'GET',headers:{
      host,...(cookie && {cookie}),...(body && {origin,'content-type':'application/json'}),...headers}});
    req.end(body && JSON.stringify(body));
    const [response]=await once(req,'response');
    let text='';
    for await (const chunk of response) text+=chunk;
    return {status:response.statusCode,headers:response.headers,text};
  }
  const admit=(body,headers)=>get('/admit',null,body,headers);
  async function dial(cookie,first,local=false) {
    const socket=new WebSocket((local?server.url:endpoint).replace('http:', 'ws:')+'/socket',local?{}:{origin,headers:{host,cookie}});
    const messages=on(socket,'message',{signal:t.signal,close:['close']});
    const send=packet=>socket.send(JSON.stringify(packet));
    async function read(type) {
      for (;;) {
        const {value,done}=await messages.next();
        assert.ok(!done,'Socket closed before expected packet');
        const packet=JSON.parse(value[0].toString());
        if (!type || packet.type===type) return packet;
        assert.ok(packet.type!=='error','Unexpected error reply');
      }
    }
    await once(socket,'open');
    send({protocol,build:gameBuild,...first});
    const hello=await read();
    return {hello,send,read,close:async()=>{socket.close();await once(socket,'close');}};
  }
  async function denySocket(headers={}) {
    const socket=new WebSocket(endpoint.replace('http:','ws:')+'/socket',{headers:{host,...headers}});
    const [error]=await once(socket,'error');
    assert.match(error.message,/403/);
  }
  const owner=await dial(null,{type:'create',mode:'coop',mapId,variant},true);
  const {mode,room,invite}=owner.hello;
  assert.ok(invite);
  return {local:server.url,get,admit,dial,owner,denySocket,ticket:{mode,room,invite},join:{type:'guest',room}};
}

function session(result) {
  assert.equal(result.status,200);
  const header=result.headers['set-cookie'][0];
  assert.ok(/^__Host-frimas=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict$/.test(header));
  return header.split(';')[0];
}

test('HTTPS admission binds the selected map to the invitation, page and socket',{timeout:15000},async t=>{
  const mapId='spillway';
  const {get,admit,dial,join,ticket}=await setup(t,undefined,mapId);
  const path='/invite/coop/'+ticket.room;
  assert.equal((await get(path+'?map=spillway')).status,200);
  assert.equal((await get(path+'?map=unknown')).status,403);
  assert.equal((await admit({...ticket,mapId:'gorge'})).status,403);
  const accepted=await admit({...ticket,mapId});
  const cookie=session(accepted);
  const {location}=JSON.parse(accepted.text);
  assert.equal(new URL(location,origin).searchParams.get('map'),mapId);
  assert.equal((await get(location,cookie)).status,200);
  assert.equal((await get(location.replace('spillway','gorge'),cookie)).status,403);
  assert.equal((await dial(cookie,{...join,mapId:'line42'})).hello.code,'invalidJoin');
  assert.equal((await dial(cookie,{...join,mapId})).hello.mapId,mapId);
});

test('HTTPS guest admission respects rescue-only and defusal-only layouts',{timeout:20000},async t=>{
  const mapId='marquee',variant='hostage';
  const {get,admit,dial,join,ticket}=await setup(t,undefined,mapId,variant);
  const path='/invite/coop/'+ticket.room+'?map=';
  assert.equal((await get(path+'marquee')).status,403);
  assert.equal((await get(path+'chasm&variant=hostage')).status,403);
  assert.match((await get(path+'chasm')).text,/data-en="Chasm" data-fr="Gouffre"/);
  assert.match((await get(path+'marquee&variant=hostage')).text,/data-en="Marquee"/);
  assert.equal((await admit({...ticket,mapId})).status,400);
  assert.equal((await admit({...ticket,mapId:'chasm',variant})).status,400);
  const accepted=await admit({...ticket,mapId,variant});
  const cookie=session(accepted);
  assert.equal((await get(JSON.parse(accepted.text).location,cookie)).status,200);
  assert.equal((await dial(cookie,{...join,mapId,variant})).hello.variant,variant);
});

test('An HTTPS Rescue invite, guest page and seat share the same objective',{timeout:20000},async t=>{
  const mapId='sugar-shack',variant='hostage';
  const {get,admit,dial,join,ticket}=await setup(t,undefined,mapId,variant);
  const path='/invite/coop/'+ticket.room+'?map='+mapId;
  assert.equal((await get(path+'&variant=hostage')).status,200);
  assert.equal((await get(path+'&variant=vip')).status,403);
  assert.equal((await admit({...ticket,mapId})).status,403);
  const accepted=await admit({...ticket,mapId,variant});
  const cookie=session(accepted);
  const {location}=JSON.parse(accepted.text);
  assert.equal(new URL(location,origin).searchParams.get('variant'),variant);
  assert.equal((await get(location,cookie)).status,200);
  assert.equal((await get(location.replace('variant=hostage','variant=defusal'),cookie)).status,403);
  assert.equal((await dial(cookie,{...join,mapId})).hello.code,'invalidJoin');
  assert.equal((await dial(cookie,{...join,mapId,variant})).hello.variant,variant);
});

test('guest listener serves only an invitation until an explicit same-origin redemption', {timeout:15000},async t=>{
  const {get,admit,denySocket,ticket}=await setup(t);
  for (const path of ['/','/private/coop','/engine/start.js','/local/client.js','/registry.json','/chokepoint.html','/coop','/stop-internet'])
    assert.equal((await get(path)).status,403);
  const page=await get('/invite/coop/'+ticket.room);
  assert.equal(page.status,200);
  assert.ok(!page.text.includes(ticket.invite));
  assert.equal(page.headers['referrer-policy'],'no-referrer');
  assert.match(page.headers['content-security-policy'],/frame-ancestors 'none'/);
  assert.equal((await get('/entry.js',null,null,{host:'spoof.test','x-forwarded-host':host})).status,403);
  await denySocket({origin});
  for (const wrong of ['null','https://another.example.test','http://'+host])
    assert.equal((await admit(ticket,{origin:wrong})).status,403);
  assert.equal((await admit(ticket,{'content-type':'text/plain'})).status,415);
  assert.equal((await admit({...ticket,unexpected:1})).status,400);
  assert.equal((await admit({...ticket,mode:'versus'})).status,403);
  assert.equal((await admit({...ticket,invite:'a'.repeat(600)})).status,413);
  const results=await Promise.all([admit(ticket),admit(ticket)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,403]);
  const accepted=results.find(r=>r.status===200);
  const cookie=session(accepted);
  assert.ok(!accepted.text.includes(ticket.invite) && !accepted.text.includes(cookie.split('=')[1]));
  await denySocket({cookie});
  await denySocket({cookie,origin:'https://wrong.example.test'});
  const {location}=JSON.parse(accepted.text);
  assert.equal((await get(location,cookie)).status,200);
  for (const path of [location+'&manual=0',location.replace('frontenac','furnace'),'/local/lobby.js','/private/coop','/index.html',
    '/maps/official/furnace/scene.js','/local/%2e%2e/chokepoint.html','/chokepoint.html','/vendor/','/.env'])
    assert.equal((await get(path,cookie)).status,403);
  const asset=await get('/engine/start.js',cookie);
  assert.equal(asset.status,200);
  assert.ok(asset.headers.etag);
  assert.equal((await get('/engine/start.js',cookie,null,{'if-none-match':asset.headers.etag})).status,304);
  assert.equal((await get('/engine/start.js',null,null,{'if-none-match':asset.headers.etag})).status,403);
});

test('guest access cannot create, choose a seat, steal a live session or outlast cancellation', {timeout:15000},async t=>{
  const {get,admit,dial,join,owner,ticket,denySocket}=await setup(t);
  const first=session(await admit(ticket));
  owner.send({type:'invite'});
  let next=await owner.read('invite');
  while (!next.invite) next=await owner.read('invite');
  await denySocket({origin,cookie:first});
  const cookie=session(await admit({...ticket,invite:next.invite}));
  for (const packet of [{type:'create',mode:'coop'},{type:'join',mode:'coop'},{...join,room:'other'},
    {...join,seat:'OPS-0'},{type:'resume',room:join.room,token:owner.hello.token}])
    assert.equal((await dial(cookie,packet)).hello.code,'invalidJoin');
  const guest=await dial(cookie,join);
  assert.equal(guest.hello.role,'guest');
  assert.equal(guest.hello.seat,'OPS-1');
  assert.ok(!guest.hello.token && !guest.hello.invite);
  assert.equal((await dial(cookie,join)).hello.code,'seatBusy');
  for (const type of ['cancel','invite']) {
    guest.send({type});
    assert.equal((await guest.read('error')).code,'forbidden');
  }
  await guest.close();
  const resumed=await dial(cookie,join);
  assert.equal(resumed.hello.seat,'OPS-1');
  owner.send({type:'cancel'});
  assert.equal((await resumed.read('closed')).reason,'cancelled');
  await denySocket({origin,cookie});
  assert.equal((await get('/engine/start.js',cookie)).status,403);
});

test('guest download and reconnect grants expire independently of link reuse', {timeout:12000},async t=>{
  const {get,admit,owner,dial,ticket,join,denySocket}=await setup(t,{inviteMs:650,reserveMs:650});
  const first=session(await admit(ticket));
  await delay(800);
  assert.equal((await get('/engine/start.js',first)).status,403);
  owner.send({type:'invite'});
  let next=await owner.read('invite');
  while (!next.invite) next=await owner.read('invite');
  const cookie=session(await admit({...ticket,invite:next.invite}));
  const guest=await dial(cookie,join);
  await delay(800);
  assert.equal((await get('/engine/start.js',cookie)).status,200);
  await guest.close();
  await delay(800);
  await denySocket({origin,cookie});
  assert.equal((await get('/engine/start.js',cookie)).status,403);
});

test('watch links open a spectator landing page and a separate local viewer route', {timeout:15000},async t=>{
  const {local,ticket,get}=await setup(t);
  for (const mode of ['coop','versus']) {
    const path='/watch/'+mode+'/'+ticket.room;
    const page=await get(path);
    assert.equal(page.status,200);
    assert.equal(page.headers['set-cookie'],undefined);
    assert.equal(page.headers['referrer-policy'],'no-referrer');
    assert.ok(!page.text.includes(ticket.invite));
    assert.equal((await get(path+'?spectator=false')).status,403);
    const launch=await fetch(local+path,{redirect:'manual'});
    assert.equal(launch.status,302);
    const match=new URL(launch.headers.get('location'),local);
    assert.equal(match.searchParams.get('private'),'watch');
    assert.equal(match.searchParams.get('localMatch'),mode);
    assert.equal(match.searchParams.get('room'),ticket.room);
    assert.equal(match.hash,'');
    assert.match(await (await fetch(match)).text(),/meta name="chokepoint-private"/);
  }
});

test('a one-use spectator link has separate privileges and cannot replace a player cookie',
  {timeout:15000},async t=>{
    const {ticket,get,admit,owner,dial,join,denySocket}=await setup(t);
    for (const spectator of [false,1,'true',null])
      assert.equal((await admit({...ticket,spectator})).status,400);
    assert.equal((await admit({...ticket,spectator:true})).status,403);
    const admitted=await admit(ticket);
    const player=session(admitted);
    const guest=await dial(player,join);
    assert.equal(guest.hello.role,'guest');
    owner.send({type:'inviteSpectator'});
    let link=await owner.read('spectator');
    while (!link.invite) link=await owner.read('spectator');
    assert.ok(link.invite!==ticket.invite);
    const watch={...ticket,invite:link.invite,spectator:true};
    assert.equal((await admit({...ticket,invite:link.invite})).status,403);
    assert.equal((await admit({...watch,role:'guest'})).status,400);
    const conflict=await admit(watch,{cookie:player});
    assert.equal(conflict.status,409);
    assert.equal(conflict.headers['set-cookie'],undefined);

    const replies=await Promise.all([admit(watch),admit(watch)]);
    assert.deepEqual(replies.map(r=>r.status).sort(),[200,403]);
    const accepted=replies.find(r=>r.status===200);
    const viewer=session(accepted);
    assert.ok(viewer!==player);
    const playerPage=JSON.parse(admitted.text).location;
    const viewerPage=JSON.parse(accepted.text).location;
    assert.equal(new URL(viewerPage,origin).searchParams.get('private'),'viewer');
    assert.ok(!viewerPage.includes(link.invite) && !viewerPage.includes(viewer.split('=')[1]));
    assert.equal((await get(viewerPage,viewer)).status,200);
    assert.equal((await get(playerPage,viewer)).status,403);
    assert.equal((await get(viewerPage,player)).status,403);
    assert.equal((await get(viewerPage+'&private=guest',viewer)).status,403);
    assert.equal((await admit(ticket,{cookie:viewer})).status,409);
    assert.equal((await dial(viewer,{...join,role:'guest'})).hello.code,'invalidJoin');
    const watchOnly=await dial(viewer,join);
    assert.equal(watchOnly.hello.role,'spectator');
    assert.equal(watchOnly.hello.seat,null);
    assert.ok(!watchOnly.hello.token && !watchOnly.hello.invite);
    await guest.close();
    const resumed=await dial(player,join);
    assert.equal(resumed.hello.seat,guest.hello.seat);
    owner.send({type:'revokeSpectator'});
    await watchOnly.read('closed');
    await denySocket({origin,cookie:viewer});
    assert.equal((await get(viewerPage,viewer)).status,403);
    assert.equal((await get(playerPage,player)).status,200);
  });
