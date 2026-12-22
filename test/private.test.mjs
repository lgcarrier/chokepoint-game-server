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
    send(request);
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
  return {dial,join,deny};
}

const player=(state,seat)=>state.players.find(p=>p.id===seat);
const resume=({room,token})=>({type:'resume',room,token});
const claim=({room,invite})=>({type:'join',room,invite});
const create=mode=>({type:'create',mode});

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
