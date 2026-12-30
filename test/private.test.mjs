import {gameBuild,protocol,MULTIPLAYER_MAPS,DEFUSAL_MAPS,RESCUE_MAPS} from '../src/game.mjs';
import assert from 'node:assert/strict';
import {on,once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import test from 'node:test';
import {startServer} from '../src/server.mjs';

// Only use the public WebSocket protocol. Keep credentials out of failure
// messages, including when a server accidentally exposes one to another seat.
async function fixture(t,privateOptions) {
  const server=await startServer({port:0,privateOptions});
  const url=new URL('/socket',server.url);
  url.protocol='ws:';
  const sockets=new Set(), secrets=new Set();
  t.after(async()=>{
    for (const socket of sockets) socket.close();
    await server.close();
  });

  async function dial(request) {
    const socket=new WebSocket(url);
    sockets.add(socket);
    const messages=on(socket,'message',{signal:t.signal,close:['close']});
    const closed=once(socket,'close');
    const send=packet=>socket.send(JSON.stringify(packet));
    async function read(type,accept=()=>true) {
      for (;;) {
        const {value,done}=await messages.next();
        assert.ok(!done,'Unexpected connection close');
        const raw=value[0].data, packet=JSON.parse(raw);
        if (packet.type!=='welcome' && packet.type!=='invite' || packet.role==='guest') {
          for (const secret of secrets) assert.ok(!raw.includes(secret),'Unexpected credential disclosure');
        }
        if (packet.type==='welcome') {
          assert.ok(typeof packet.token==='string' && packet.token.length>=20 && !secrets.has(packet.token),
            'A new session must receive a fresh seat credential');
          secrets.add(packet.token);
          if (packet.role==='guest') assert.ok(!('invite' in packet));
        }
        if (packet.invite) {
          assert.ok(typeof packet.invite==='string' && packet.invite.length>=20 && packet.expiresInMs>0);
          secrets.add(packet.invite);
        }
        if (!type || packet.type===type && accept(packet)) return packet;
        if (packet.type==='error' || packet.type==='closed') assert.fail('Unexpected '+packet.type+' while waiting for '+type);
      }
    }
    await once(socket,'open',{signal:t.signal});
    send({protocol,build:gameBuild,...request});
    const hello=await read();
    return {hello,send,read,state:accept=>read('state',accept),closed,close() { socket.close(); return closed; }};
  }
  async function join(request) {
    const peer=await dial(request);
    assert.equal(peer.hello.type,'welcome');
    return peer;
  }
  async function deny(request,...codes) {
    const peer=await dial(request);
    assert.equal(peer.hello.type,'error');
    assert.ok(codes.includes(peer.hello.code),'Incorrect rejection reason');
    await peer.closed;
  }
  return {dial,join,deny,url:server.url};
}

const player=(state,seat)=>state.players.find(p=>p.id===seat);
const resume=({room,token})=>({type:'resume',room,token});
const claim=({room,invite})=>({type:'join',room,invite});
const create=mode=>({type:'create',mode});
const rescueCounts={frontenac:4,'sugar-shack':4,abyss:2,yokocho:4,caldera:2,aurora:2,monsoon:2,medina:2};

test('map choice survives host, guest and spectator redirects',async t=>{
  const {url}=await fixture(t);
  const room=crypto.randomUUID();
  const lobby=await (await fetch(url+'/')).text();
  const mapSelect=lobby.match(/<select id="map"[^>]*>([\s\S]*?)<\/select>/)[1];
  const options=Array.from(mapSelect.matchAll(/<option value="([^"]+)"/g),m=>m[1]);
  assert.deepEqual(options,MULTIPLAYER_MAPS);
  assert.equal(DEFUSAL_MAPS.length,30);
  assert.equal(RESCUE_MAPS.length,25);
  assert.match(lobby,/<option value="canopy" data-fr="Canopée">Canopy<\/option>/);
  assert.ok(lobby.includes('data-defusal="'+DEFUSAL_MAPS.join(' ')+'"'));
  assert.ok(lobby.includes('data-rescue="'+RESCUE_MAPS.join(' ')+'"'));
  for (const mapId of Object.keys(rescueCounts)) assert.ok(RESCUE_MAPS.includes(mapId),mapId);
  for (const mapId of MULTIPLAYER_MAPS) {
    for (const path of ['/private/coop','/invite/versus/'+room,'/watch/coop/'+room,'/versus']) {
      const response=await fetch(url+path+'?map='+mapId+'&variant=hostage',{redirect:'manual'});
      if (!RESCUE_MAPS.includes(mapId)) { assert.equal(response.status,400); continue; }
      const params=new URL(response.headers.get('location'),url).searchParams;
      assert.equal(params.get('map'),mapId);
      assert.equal(params.get('variant'),'hostage');
    }
  }
  for (const mapId of MULTIPLAYER_MAPS) {
    for (const path of ['/private/versus','/invite/versus/'+room,'/watch/versus/'+room,'/coop']) {
      const response=await fetch(url+path+'?map='+mapId+'&lang=fr',{redirect:'manual'});
      if (!DEFUSAL_MAPS.includes(mapId)) { assert.equal(response.status,400); continue; }
      assert.equal(response.status,302);
      const params=new URL(response.headers.get('location'),url).searchParams;
      assert.equal(params.get('map'),mapId);
      assert.equal(params.get('variant'),'defusal');
    }
  }
  for (const query of ['map=unknown','map=marquee','map=marquee&variant=defusal','map=chasm&variant=hostage',
    'map=frontenac&variant=vip','map=proving-grounds&variant=practice','map=kowloon&variant=kowloon_catwalk_watch']) {
    for (const route of ['/private/coop?', '/chokepoint.html?localMatch=versus&'])
      assert.equal((await fetch(url+route+query,{redirect:'manual'})).status,400,route+query);
  }
});

test('admission rejects unknown maps and keeps shared rooms separate by map', {timeout:15000},async t=>{
  const {join,deny}=await fixture(t);
  for (const mission of [{mapId:'marquee'},{mapId:'chasm',variant:'hostage'},{mapId:'proving-grounds',variant:'practice'}]) {
    await deny({...create('coop'),...mission},'invalidJoin');
    await deny({type:'join',mode:'versus',...mission},'invalidJoin');
  }
  for (const mapId of ['unknown',null,['gorge'],''])
    await deny({...create('coop'),mapId},'invalidJoin');
  const first=await join({type:'join',mode:'coop'});
  const second=await join({type:'join',mode:'coop',mapId:'line42'});
  assert.equal(first.hello.mapId,'frontenac');
  assert.equal(second.hello.mapId,'line42');
  assert.equal(first.hello.seat,second.hello.seat);
  assert.equal((await second.state()).status,'waiting');
});

const spawns={
  gorge:[84,8.5,28],line42:[27.85,-8.5,70.5],spillway:[54.5,14,14],
  ruelle:[46,0,12],ferry:[78,7.6,21],beton:[46,7.5,14],'sugar-shack':[45,0,13],
  abyss:[45.31,3,6.43],yokocho:[47,0,13],caldera:[45,5,14],aurora:[45.5,2,14],monsoon:[47,2.5,14],medina:[44,2.5,12],
};
for (const [mapId,spawn] of Object.entries(spawns))
  test(mapId+' pins player, spectator and reconnect to the same world',{timeout:20000},async t=>{
    const {join,deny}=await fixture(t);
    const host=await join({...create('versus'),mapId});
    assert.equal(host.hello.mapId,mapId);
    const {x,y,z}=player(await host.state(),'OPS-0').position;
    // The deck height comes from a Float32 collision mesh.
    assert.deepEqual([x,Number(y.toFixed(4)),z],spawn);
    const ticket=claim(host.hello);
    await deny(ticket,'invalidInvite');
    const guest=await join({...ticket,mapId});
    assert.equal(guest.hello.mapId,mapId);
    host.send({type:'inviteSpectator'});
    const {invite}=await host.read('spectator');
    const watch={type:'watch',room:host.hello.room,invite};
    await deny({...watch,mapId:'frontenac'},'invalidInvite');
    const viewer=await join({...watch,mapId});
    assert.equal(viewer.hello.mapId,mapId);
    assert.equal((await viewer.state(s=>s.tick>0)).status,'playing');
    await guest.close();
    await deny(resume(guest.hello),'invalidToken');
    const back=await join({...resume(guest.hello),mapId});
    assert.equal(back.hello.seat,guest.hello.seat);
    assert.equal(back.hello.mapId,mapId);
  });

test('private rooms isolate simultaneous teams, legacy joins and competing invitation claims',
  {timeout:20000},async t=>{
    const {dial,join,deny}=await fixture(t);
    const [a,waiting]=await Promise.all([join(create('coop')),join(create('coop'))]);
    assert.ok(a.hello.room && waiting.hello.room && a.hello.room!==waiting.hello.room);
    assert.ok(a.hello.invite && waiting.hello.invite && a.hello.invite!==waiting.hello.invite);
    for (const host of [a,waiting]) {
      assert.equal(host.hello.role,'host');
      assert.equal(host.hello.seat,'OPS-0');
      assert.equal((await host.state()).status,'waiting');
    }
    const legacy=await join({type:'join',mode:'coop'});
    assert.ok(!legacy.hello.room && !legacy.hello.invite);
    assert.equal(legacy.hello.seat,'OPS-0');
    assert.equal((await legacy.state()).status,'waiting');

    await waiting.close();
    await deny({type:'join',mode:'coop',token:waiting.hello.token},'invalidToken');
    await deny({type:'join',room:a.hello.room},'invalidInvite','invalidJoin');
    await deny({...claim(a.hello),invite:waiting.hello.invite},'invalidInvite');
    await deny({...claim(a.hello),invite:a.hello.token},'invalidInvite');
    await deny({...resume(a.hello),token:waiting.hello.token},'invalidToken');
    await deny({...resume(a.hello),token:a.hello.invite},'invalidToken');
    await deny(resume(a.hello),'seatBusy');

    a.send({type:'invite'});
    const rotated=await a.read('invite');
    assert.ok(rotated.invite && rotated.invite!==a.hello.invite);
    await deny(claim(a.hello),'invalidInvite');
    const ticket=claim({room:a.hello.room,invite:rotated.invite});
    const race=await Promise.all([dial(ticket),dial(ticket)]);
    const guest=race.find(p=>p.hello.type==='welcome');
    const loser=race.find(p=>p.hello.type==='error');
    assert.ok(guest && loser,'Exactly one guest may claim an invitation');
    assert.equal(loser.hello.code,'invalidInvite');
    await loser.closed;
    assert.equal(guest.hello.role,'guest');
    assert.equal(guest.hello.seat,'OPS-1');
    assert.ok(guest.hello.room===a.hello.room);
    for (const type of ['invite','cancel']) {
      guest.send({type});
      assert.equal((await guest.read('error')).code,'forbidden');
    }
    a.send({type:'invite'});
    assert.equal((await a.read('error')).code,'seatReserved');

    // A guest can use the link while the host reconnects. Only the host
    // credential can recover that particular seat and start the match.
    const other=await join(claim(waiting.hello));
    assert.equal((await other.state()).status,'waiting');
    const b=await join(resume(waiting.hello));
    assert.equal(b.hello.seat,'OPS-0');
    assert.ok(other.hello.room===b.hello.room);
    for (const [host,peer,yaw] of [[a,guest,1],[b,other,-1]]) {
      host.send({type:'input',seq:1,input:{yaw}});
      await host.state(s=>s.ack===1);
      const state=await peer.state(s=>player(s,'OPS-0').yaw===yaw);
      assert.equal(state.players.filter(p=>!p.human).length,8);
    }
    assert.equal(player(await guest.state(s=>s.tick>=12),'OPS-0').yaw,1);
    a.send({type:'cancel'});
    for (const peer of [a,guest]) {
      assert.equal((await peer.read('closed')).reason,'cancelled');
      await peer.closed;
    }
    await deny(resume(guest.hello),'invalidToken');
    await deny(ticket,'invalidInvite');
    b.send({type:'input',seq:2,input:{yaw:.75}});
    assert.equal(player(await b.state(s=>s.ack===2),'OPS-0').yaw,.75);
  });

test('private seats retain identity and purchases across bot substitution and an empty room',
  {timeout:20000},async t=>{
    const {join,deny}=await fixture(t);
    const host=await join(create('versus'));
    const guest=await join(claim(host.hello));
    assert.equal(guest.hello.seat,'MRC-1');
    guest.send({type:'input',seq:1,input:{buy:'ballistic_vest'}});
    const paid=await guest.state(s=>s.ack===1);
    assert.equal(player(paid,'MRC-1').money,150);
    await host.state(s=>s.phase==='live');
    await host.close();
    const handoff=await guest.state(s=>!player(s,'OPS-0').human);
    assert.equal(handoff.players.filter(p=>!p.human).length,9);
    const advanced=await guest.state(s=>s.tick>=handoff.tick+45);
    assert.notDeepEqual(player(advanced,'OPS-0').position,player(handoff,'OPS-0').position);
    await deny(resume(guest.hello),'seatBusy');
    await guest.close();
    await sleep(400);
    await deny(claim(host.hello),'invalidInvite');
    const back=await join(resume(guest.hello));
    assert.equal(back.hello.role,'guest');
    assert.equal(back.hello.seat,'MRC-1');
    const empty=await back.state();
    assert.ok(empty.tick>=advanced.tick+12,'Simulation must keep advancing without clients');
    assert.equal(empty.round,paid.round);
    assert.equal(player(empty,'MRC-1').money,150);
    assert.equal(player(empty,'OPS-0').human,false);
    await deny(resume(guest.hello),'invalidToken');
    const restored=await join(resume(host.hello));
    assert.equal(restored.hello.role,'host');
    assert.equal(restored.hello.seat,'OPS-0');
    assert.ok(!restored.hello.invite);
    await deny(resume(host.hello),'invalidToken');
    const full=await back.state(s=>s.players.filter(p=>p.human).length===2);
    assert.ok(full.tick>empty.tick);
  });

test('expired invitations and reservations cannot displace a new guest or reopen an empty match',
  {timeout:12000},async t=>{
    const {join,deny}=await fixture(t,{inviteMs:500,reserveMs:700,maxRooms:1});
    const host=await join(create('coop'));
    await sleep(620);
    await deny(claim(host.hello),'invalidInvite');
    async function invite() {
      host.send({type:'invite'});
      return claim({room:host.hello.room,invite:(await host.read('invite')).invite});
    }
    const first=await join(await invite());
    const start=await first.state(s=>s.status==='playing');
    await first.close();
    await host.state(s=>!player(s,'OPS-1').human);
    host.send({type:'invite'});
    assert.equal((await host.read('error')).code,'seatReserved');
    await sleep(820);
    await deny(resume(first.hello),'invalidToken');
    const next=await join(await invite());
    assert.equal(next.hello.seat,'OPS-1');
    const active=await next.state();
    assert.equal(active.round,start.round);
    assert.ok(active.tick>start.tick && player(active,'OPS-1').human);
    await deny(resume(first.hello),'invalidToken');
    await Promise.all([host.close(),next.close()]);
    await sleep(820);
    await deny(resume(next.hello),'invalidToken');
    await deny(resume(host.hello),'invalidToken');
    // A new match can now use the single room slot.
    const fresh=await join(create('coop'));
    assert.ok(fresh.hello.room!==host.hello.room);
  });

test('a waiting host is notified when its private match expires',
  {timeout:8000},async t=>{
    const {join,deny}=await fixture(t,{waitingMs:750});
    const host=await join(create('versus'));
    assert.equal((await host.state()).status,'waiting');
    assert.equal((await host.read('closed')).reason,'expired');
    await host.closed;
    await deny(claim(host.hello),'invalidInvite');
    await deny(resume(host.hello),'invalidToken');
  });

test('a cancelled waiting match invalidates its link and releases private room capacity',
  {timeout:8000},async t=>{
    const {join,deny}=await fixture(t,{maxRooms:1});
    const first=await join(create('coop'));
    assert.equal((await first.state()).status,'waiting');
    await deny(create('versus'),'capacity');
    first.send({type:'cancel'});
    assert.equal((await first.read('closed')).reason,'cancelled');
    await first.closed;

    const second=await join(create('versus'));
    assert.ok(second.hello.room!==first.hello.room);
    assert.equal((await second.state()).status,'waiting');
    await deny(resume(first.hello),'invalidToken');
    await deny(claim(first.hello),'invalidInvite');
    const invited=await join(claim(second.hello));
    assert.equal(invited.hello.seat,'MRC-1');
  });

test('one invited spectator can watch both sides without claiming a seat or issuing commands',
  {timeout:15000},async t=>{
    const {dial,join,deny}=await fixture(t);
    let host=await join(create('versus'));
    const {room}=host.hello;
    assert.deepEqual(host.hello.spectator,{status:'off'});
    host.send({type:'inviteSpectator'});
    const link=await host.read('spectator');
    assert.equal(link.status,'invited');
    assert.ok(link.invite && link.invite!==host.hello.invite && link.expiresInMs>0);
    const watch={type:'watch',room,invite:link.invite};
    await deny({...watch,invite:host.hello.invite},'invalidInvite');
    await deny({...watch,type:'join'},'invalidInvite');
    await deny({...watch,seat:'OPS-0'},'invalidJoin');
    const attempts=await Promise.all([dial(watch),dial(watch)]);
    const viewer=attempts.find(p=>p.hello.type==='welcome');
    const denied=attempts.find(p=>p.hello.type==='error');
    assert.ok(viewer && denied);
    assert.equal(denied.hello.code,'invalidInvite');
    await denied.closed;
    assert.equal(viewer.hello.role,'spectator');
    assert.equal(viewer.hello.seat,null);
    assert.equal(viewer.hello.reserveMs,30000);
    assert.ok(!viewer.hello.invite && !viewer.hello.spectator);
    assert.equal((await viewer.state()).status,'waiting');
    assert.equal((await host.read('spectator')).status,'connected');
    await deny(resume(viewer.hello),'seatBusy');
    await deny({...watch,invite:viewer.hello.token},'invalidInvite');
    await host.close();
    host=await join(resume(host.hello));
    assert.deepEqual(host.hello.spectator,{status:'connected'});
    const guest=await join(claim(host.hello));
    assert.ok(!guest.hello.spectator);
    for (const client of [guest,viewer]) {
      for (const type of ['inviteSpectator','revokeSpectator']) {
        client.send({type});
        assert.equal((await client.read('error')).code,'forbidden');
      }
    }
    viewer.send({type:'cancel'});
    assert.equal((await viewer.read('error')).code,'forbidden');
    viewer.send({type:'input',seq:1,input:{yaw:2,buy:'ballistic_vest'}});
    assert.equal((await viewer.read('error')).code,'invalidInput');
    host.send({type:'input',seq:1,input:{yaw:1}});
    const applied=await host.state(s=>s.ack===1);
    const state=await viewer.state(s=>s.tick>=applied.tick);
    assert.equal(state.status,'playing');
    assert.equal(player(state,'OPS-0').yaw,1);
    assert.equal(state.players.length,10);
    assert.equal(state.players.filter(p=>p.human).length,2);
    assert.ok(state.players.every(p=>p.observation?.ammo && !p.movement && !p.inventory));
    assert.ok(applied.players.every(p=>!p.observation));
    for (const field of ['ack','probe','latencyMs','peerReserveMs','token','invite']) assert.ok(!(field in state));

    await viewer.close();
    const reserved=await host.read('spectator');
    assert.ok(reserved.status==='reserved' && reserved.expiresInMs>0 && !reserved.invite);
    const back=await join(resume(viewer.hello));
    assert.equal(back.hello.role,'spectator');
    assert.equal((await host.read('spectator')).status,'connected');
    await deny(resume(viewer.hello),'invalidToken');
    host.send({type:'inviteSpectator'});
    const replacement=await host.read('spectator');
    assert.equal((await back.read('closed')).reason,'revoked');
    await deny(resume(back.hello),'invalidToken');
    const next=await join({...watch,invite:replacement.invite});
    assert.equal((await host.read('spectator')).status,'connected');
    host.send({type:'cancel'});
    for (const peer of [host,guest,next]) assert.equal((await peer.read('closed')).reason,'cancelled');
    await deny(resume(next.hello),'invalidToken');
  });

// Network revision and game build are checked before room/seat mutation.
test('stale clients cannot consume an invitation or rotate a valid seat',async t=>{
  const {join,deny}=await fixture(t);
  const owner=await join(create('coop'));
  await deny({...claim(owner.hello),build:'old'},'versionMismatch');
  await deny({...claim(owner.hello),protocol:protocol-1},'versionMismatch');
  const peer=await join(claim(owner.hello));
  await peer.close();
  await deny({...resume(peer.hello),protocol:undefined},'versionMismatch');
  const restored=await join(resume(peer.hello));
  assert.equal(restored.hello.seat,peer.hello.seat);
});

test('limited visibility is locked for the room and never issues a viewer link',async t=>{
  const {join,deny}=await fixture(t);
  await deny({...create('coop'),fairPlay:true},'invalidJoin');
  await deny({...create('versus'),fairPlay:'no'},'invalidJoin');
  const owner=await join({...create('versus'),fairPlay:true});
  assert.ok(!('spectator' in owner.hello));
  owner.send({type:'inviteSpectator'});
  assert.equal((await owner.read('error')).code,'forbidden');
  const peer=await join(claim(owner.hello));
  for (const client of [owner,peer]) {
    const state=await client.state(p=>p.status==='playing');
    assert.equal(state.fairPlay,true);
    assert.equal(state.players.length,10);
    assert.ok(state.players.some(p=>p.hidden && !p.position));
    assert.ok(state.players.find(p=>p.id===client.hello.seat).movement);
  }
  await peer.close();
  const restored=await join(resume(peer.hello));
  assert.equal((await restored.state()).fairPlay,true);
});

test('voluntary exit frees only the departing seat and permits immediate replacement',
  {timeout:15000},async t=>{
    const {join,deny}=await fixture(t);
    const host=await join(create('coop'));
    const {room}=host.hello;
    const guest=await join(claim(host.hello));
    async function watch() {
      host.send({type:'inviteSpectator'});
      const {invite}=await host.read('spectator',p=>p.status==='invited');
      const viewer=await join({type:'watch',room,invite});
      await host.read('spectator',p=>p.status==='connected');
      return viewer;
    }
    const viewer=await watch();
    const start=await host.state(s=>s.status==='playing');
    host.send({type:'leave'});
    assert.equal((await host.read('error')).code,'forbidden');
    for (const client of [guest,viewer]) {
      client.send({type:'leave',slot:0});
      assert.equal((await client.read('error')).code,'invalidInput');
    }
    async function depart(peer) {
      peer.send({type:'leave'});
      assert.equal((await peer.read('closed')).reason,'left');
      await peer.closed;
      await deny(resume(peer.hello),'invalidToken');
    }
    await depart(guest);
    const vacant=await host.state(s=>s.peerReserveMs===0);
    assert.equal(player(vacant,guest.hello.seat).human,false);
    assert.ok(vacant.tick>start.tick);
    await viewer.state(s=>s.tick>vacant.tick);
    await deny(claim(host.hello),'invalidInvite');
    host.send({type:'invite'});
    const replacement=await join(claim({room,...await host.read('invite')}));
    assert.equal(replacement.hello.seat,guest.hello.seat);
    await depart(viewer);
    assert.equal((await host.read('spectator')).status,'off');
    const watching=await watch();
    const continued=await watching.state(s=>s.tick>vacant.tick);
    assert.equal(continued.players.filter(p=>p.human).length,2);
    host.send({type:'cancel'});
    for(const peer of [host,replacement,watching])assert.equal((await peer.read('closed')).reason,'cancelled');
  });


for (const [mapId,count] of Object.entries(rescueCounts))
  test(mapId+' binds players, spectators and reconnects to the same rescue cast',{timeout:30000},async t=>{
    const {join,deny}=await fixture(t);
    const mission={mapId,variant:'hostage'};
    for (const variant of ['vip','unknown',null,[],1])
      await deny({...create('coop'),mapId,variant},'invalidJoin');
    const host=await join({...create('coop'),...mission});
    assert.equal(host.hello.variant,'hostage');
    const {castSeed,hostages}=(await host.state()).objective;
    // Themed rosters use the match seed directly.
    if (['yokocho','caldera','aurora','monsoon','medina'].includes(mapId)) assert.equal(castSeed,undefined);
    else assert.equal(castSeed,castSeed>>>0);
    assert.equal(hostages.length,count);
    assert.equal(new Set(hostages.map(h=>h.skin)).size,count);
    const roster=actors=>actors.map(({id,skin})=>[id,skin]);
    function checkCast({objective}) {
      assert.equal(objective.kind,'hostage');
      assert.equal(objective.castSeed,castSeed);
      assert.deepEqual(roster(objective.hostages),roster(hostages));
    }
    await deny({...claim(host.hello),mapId},'invalidInvite');
    const guest=await join({...claim(host.hello),...mission});
    const packet=await guest.state(s=>s.tick>0);
    checkCast(packet);
    for (const h of packet.objective.hostages) {
      assert.ok(h.skin && h.hostagePose && h.position && h.health>0);
      assert.equal(h.fear,null);
      assert.equal(h.leader,null);
    }
    host.send({type:'inviteSpectator'});
    const {invite}=await host.read('spectator');
    const watch={type:'watch',room:host.hello.room,invite,mapId};
    await deny(watch,'invalidInvite');
    const viewer=await join({...watch,...mission});
    checkCast(await viewer.state());
    await guest.close();
    await deny({...resume(guest.hello),mapId},'invalidToken');
    const back=await join({...resume(guest.hello),...mission});
    assert.equal(back.hello.seat,guest.hello.seat);
    checkCast(await back.state());
  });

test('Co-op clients on one map with different objectives get separate rooms',{timeout:15000},async t=>{
  const {join}=await fixture(t);
  const params={type:'join',mode:'coop',mapId:'gorge'};
  const a=await join(params);
  const b=await join({...params,variant:'hostage'});
  assert.equal(a.hello.seat,b.hello.seat);
  assert.equal((await a.state()).objective.kind,'defusal');
  assert.equal((await b.state()).objective.kind,'hostage');
});
