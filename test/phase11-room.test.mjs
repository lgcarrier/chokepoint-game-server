import test from 'node:test';
import assert from 'node:assert/strict';
import {createPrivateRooms} from '../src/private.mjs';

const create={type:'create',mode:'versus',lobby:true};
const ready={type:'lobby',ready:true};
const ids=peer=>peer.lobby.players.map(p=>p.seat);
const actor=(peer,id=peer.welcome.seat)=>peer.state.players.find(p=>p.id===id);

function fixture(t,format,options={},limits={}) {
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const rooms=createPrivateRooms({allowLobby:true,maxRooms:1,...limits});
  function advance(ms) { rooms.advance(now+=ms); }
  function open(packet) {
    const peer={};
    const session=rooms.connect({send(p){peer[p.type]=p;},close(){}},packet);
    assert.equal(session.error,undefined);
    return Object.assign(peer,session);
  }
  const host=open({...create,format,...options});
  const {room,invites}=host.welcome;
  function claim({slot,invite}) { return {type:'join',room,slot,invite}; }
  function join(slot) { return open(claim(invites.find(link=>link.slot===slot))); }
  function resume({welcome:{slot,token}}) { return {type:'resume',room,slot,token}; }
  function deny(packet,code) { assert.equal(rooms.connect({},packet).error,code); }
  return {host,room,invites,open,advance,join,claim,resume,deny,rooms};
}

test('only a private versus lobby can request an exact, bounded format',()=>{
  const rooms=createPrivateRooms({allowLobby:true});
  const format={ops:2,mrc:3,bots:true};
  assert.equal(createPrivateRooms().connect({},{...create,format}).error,'invalidJoin');
  for (const packet of [{...create,mode:'coop'},{...create,lobby:false},{type:'create',mode:'versus'}])
    assert.equal(rooms.connect({},{...packet,format}).error,'invalidJoin');
  for (const value of [null,[],true,{},undefined,{ops:1,mrc:1},{...format,bots:1},{...format,slot:1},
    ...['ops','mrc'].flatMap(team=>[0,-1,6,1.5,'2',Infinity].map(size=>({...format,[team]:size})))])
    assert.equal(rooms.connect({},{...create,format:value}).error,'invalidJoin');
  assert.equal(rooms.size,0);
});

test('5v5 has ten independent human seats, ready votes, loadouts and command acknowledgements',t=>{
  const format={ops:5,mrc:5,bots:false};
  const {host,invites,join,advance}=fixture(t,format,{team:'MRC'});
  assert.deepEqual(host.welcome.format,format);
  assert.equal(host.welcome.slot,0);
  assert.equal('invite' in host.welcome,false);
  assert.equal(new Set(invites.map(i=>i.invite)).size,9);
  assert.deepEqual(invites.map(i=>i.slot),[1,2,3,4,5,6,7,8,9]);
  assert.deepEqual(ids(host),['MRC-0','OPS-0','MRC-1','OPS-1','MRC-2','OPS-2','MRC-3','OPS-3','MRC-4','OPS-4']);
  const peers=[host];
  host.input(ready);
  for (let slot=1;slot<=9;slot++) {
    const peer=join(slot);
    peers.push(peer);
    assert.equal(peer.welcome.slot,slot);
    assert.equal(peer.welcome.seat,ids(host)[slot]);
    assert.equal(peer.lobby.players[slot].slot,slot);
    assert.deepEqual(peer.lobby.format,format);
    assert.equal('invites' in peer.welcome,false);
    assert.equal('peerReserveMs' in peer.state,false);
    assert.equal(peer.input({...ready,team:slot%2 ? 'MRC':'OPS'}),false);
    assert.equal(host.lobby.stage,'setup');
    peer.input({...ready,name:'Guest '+slot});
  }
  assert.equal(host.lobby.stage,'countdown');
  advance(3000);
  for (const [slot,peer] of peers.entries()) {
    assert.equal(peer.state.status,'playing');
    assert.equal(peer.state.players.filter(p=>p.human).length,10);
    assert.equal(actor(peer).money,800);
    assert.ok(peer.input({type:'input',seq:slot+1,input:{yaw:slot/10,buy:'ballistic_vest'}}));
  }
  advance(84);
  for (const [slot,peer] of peers.entries()) {
    assert.equal(peer.state.ack,slot+1);
    assert.equal(actor(peer).armor,100);
    assert.equal(actor(host,peer.welcome.seat).yaw,slot/10);
  }
});

test('one-use links, token rotation and read-only spectators stay isolated by slot',t=>{
  const f=fixture(t,{ops:1,mrc:3,bots:true},{},{inviteMs:5000});
  const {host,invites,claim,open,deny,room,advance,resume}=f;
  const ticket=claim(invites[0]);
  for (const slot of [undefined,null,0,1.5,'1',2,4]) deny({...ticket,slot},'invalidInvite');
  for (const slot of [undefined,null,0,1.5,'1',4]) assert.equal(host.input({type:'invite',slot}),false);
  host.input({type:'invite',slot:2});
  assert.equal(host.invite.slot,2);
  assert.equal(host.invite.expiresInMs,5000);
  deny(claim(invites[1]),'invalidInvite');
  const guest=open(ticket);
  deny(ticket,'invalidInvite');
  guest.input({type:'invite',slot:3});
  assert.equal(guest.error.code,'forbidden');
  host.input({type:'inviteSpectator'});
  const watch=open({type:'watch',room,invite:host.spectator.invite});
  assert.equal(watch.welcome.slot,null);
  watch.input(ready);
  assert.equal(watch.error.code,'forbidden');
  for (const peer of [guest,watch]) {
    const wire=JSON.stringify(peer);
    for (const secret of [host.welcome.token,...invites.map(i=>i.invite),host.invite.invite,host.spectator.invite])
      assert.equal(wire.includes(secret),false,'unexpected host credential');
  }
  watch.leave();
  deny({...resume(watch),slot:2},'invalidToken');
  assert.equal(open({type:'resume',room,token:watch.welcome.token}).welcome.role,'spectator');
  deny(resume(guest),'seatBusy');
  const reconnect=resume(guest);
  guest.leave();
  for (const slot of [undefined,null,0,'1',2]) deny({...reconnect,slot},'invalidToken');
  const back=open(reconnect);
  assert.equal(back.welcome.slot,1);
  deny(reconnect,'invalidToken');
  host.leave();
  back.input(ready);
  advance(3000);
  assert.equal(back.lobby.stage,'setup');
  const owner=open(resume(host));
  assert.deepEqual(owner.welcome.invites.map(p=>p.slot),[2,3]);
  assert.ok(owner.welcome.invites[0].invite===host.invite.invite);
  advance(2000);
  deny(claim(invites[2]),'invalidInvite');
  deny(claim(host.invite),'invalidInvite');
});

test('asymmetric teams can start with bots, pause for a new arrival and refill a reserved seat',t=>{
  const {host,join,open,advance,claim,resume,deny}=fixture(t,{ops:1,mrc:5,bots:true});
  assert.deepEqual(ids(host),['OPS-0','MRC-0','MRC-1','MRC-2','MRC-3','MRC-4']);
  host.input(ready);
  advance(2999);
  const first=join(5);
  advance(2);
  assert.equal(host.lobby.stage,'setup');
  assert.equal(host.lobby.players[0].ready,true);
  first.input(ready);
  advance(3000);
  assert.equal(host.state.players.length,6);
  assert.equal(host.state.players.filter(p=>!p.human).length,4);
  const late=join(4);
  const seat=late.welcome.seat;
  assert.equal(seat,'MRC-3');
  late.input({type:'lobby',name:'René'});
  advance(84);
  assert.equal(actor(host,seat).human,true);
  late.leave();
  assert.equal(host.lobby.players[4].reserveMs,90_000);
  advance(84);
  assert.equal(actor(host,seat).human,false);
  const restored=open(resume(late));
  assert.equal(restored.lobby.players[4].name,'René');
  assert.equal(restored.welcome.seat,seat);
  restored.leave();
  advance(89_999);
  host.input({type:'invite',slot:4});
  assert.equal(host.error.code,'seatReserved');
  advance(1);
  assert.equal(host.lobby.players[4].reserveMs,0);
  assert.equal(host.lobby.players[4].name,'');
  host.input({type:'invite',slot:4});
  deny(resume(restored),'invalidToken');
  const replacement=open(claim(host.invite));
  assert.equal(replacement.welcome.seat,seat);
  assert.equal(actor(replacement).human,true);
});

test('a solo host can play a complete custom round set with bots, switch sides and rematch',t=>{
  const {host,advance}=fixture(t,{ops:1,mrc:1,bots:true},{fairPlay:true});
  host.input({type:'inviteSpectator'});
  assert.equal(host.error.code,'forbidden');
  host.input(ready);
  advance(3000);
  assert.equal(host.state.players.length,2);
  assert.equal(actor(host,'MRC-0').human,false);
  let switched=false;
  for (let i=0;i<90_000 && host.lobby.stage==='playing';i++) {
    advance(84);
    if (!switched && actor(host).team==='MRC') {
      assert.deepEqual(ids(host),['OPS-0','MRC-0']);
      assert.deepEqual(host.lobby.players.map(p=>p.team),['MRC','OPS']);
      switched=true;
    }
  }
  assert.equal(switched,true);
  assert.equal(host.lobby.stage,'ended');
  assert.deepEqual(host.lobby.players.map(p=>p.team),['OPS','MRC']);
  host.input(ready);
  advance(3000);
  assert.equal(host.restart.match,2);
  assert.equal(host.state.tick,0);
  assert.equal(actor(host).team,'OPS');
  assert.equal(actor(host,'MRC-0').human,false);
});
