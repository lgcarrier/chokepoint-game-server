import test from 'node:test';
import assert from 'node:assert/strict';
import {createPrivateRooms} from '../src/private.mjs';

const ready={type:'lobby',ready:true};
const move=(from,to)=>({type:'lobby',move:from,to});
const release=slot=>({type:'lobby',release:slot});
const seats=peer=>peer.lobby.players.map(p=>p.seat);
const actor=(peer,id)=>peer.state.players.find(p=>p.id===id);
const unavailable=(p,command)=>{
  delete p.lobbyError;
  assert.equal(p.input(command),true);
  assert.deepEqual(p.lobbyError,{type:'lobbyError',code:'unavailable'});
};

function fixture(t,format={ops:2,mrc:2,bots:true},options={}) {
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const rooms=createPrivateRooms({allowLobby:true});
  function advance(ms) { rooms.advance(now+=ms); }
  function open(packet) {
    const peer={};
    const session=rooms.connect({send(p){peer[p.type]=p;},close(){}},packet);
    assert.equal(session.error,undefined);
    return Object.assign(peer,session);
  }
  const host=open({type:'create',mode:'versus',lobby:true,format,name:'Host',...options});
  const {room,invites}=host.welcome;
  const claim=({slot,invite})=>({type:'join',room,slot,invite});
  const join=slot=>open(claim(invites.find(i=>i.slot===slot)));
  const resume=({welcome:{slot,token}})=>({type:'resume',room,slot,token});
  function deny(packet,code) { assert.equal(rooms.connect({},packet).error,code); }
  return {host,invites,room,open,advance,claim,join,resume,deny};
}

test('self-move into a vacancy cancels countdown and changes the invitation for that channel only',t=>{
  const {host,room,open,advance,join,resume,claim,deny,invites}=fixture(t);
  const first=join(1);
  host.input({type:'inviteSpectator'});
  const watch=open({type:'watch',room,invite:host.spectator.invite});
  host.input(ready);
  first.input({...ready,name:'Élie'});
  advance(2999);
  assert.equal(host.lobby.stage,'countdown');
  assert.equal(first.input(move(1,2)),true);
  advance(5);
  for (const p of [host,first,watch]) {
    assert.equal(p.lobby.stage,'setup');
    assert.equal(p.lobby.seconds,0);
    assert.ok(p.lobby.players.every(row=>!row.ready));
    assert.deepEqual(seats(p),['OPS-0','OPS-1','MRC-0','MRC-1']);
    assert.equal(p.lobby.players[1].name,'Élie');
    assert.equal(p.lobby.players[2].name,'');
    assert.equal(actor(p,'OPS-1').human,true);
    assert.equal(actor(p,'MRC-0').human,false);
  }
  assert.equal(actor(first,'OPS-1').money,800);
  assert.equal(actor(first,'MRC-0').money,undefined);
  assert.equal(host.invite.slot,2);
  assert.equal(first.invite,undefined);
  assert.equal(watch.invite,undefined);
  deny(claim(invites[1]),'invalidInvite');
  const second=open(claim(host.invite));
  assert.equal(second.welcome.seat,'MRC-0');
  assert.equal(join(3).welcome.seat,'MRC-1');
  first.leave();
  deny({...resume(first),slot:2},'invalidToken');
  const restored=open(resume(first));
  assert.equal(restored.welcome.seat,'OPS-1');
  assert.equal(restored.welcome.slot,1);
  assert.equal(restored.lobby.players[1].name,'Élie');
});

test('the host can swap occupied seats in a full 5v5 without trading roles, controls or visibility',t=>{
  const {host,join,advance,open,resume}=fixture(t,{ops:5,mrc:5,bots:false},{fairPlay:true});
  const peers=[host,...Array.from({length:9},(_,i)=>join(i+1))];
  for(const [i,p] of peers.entries())p.input({...ready,name:'Player '+i});
  assert.equal(host.lobby.stage,'countdown');
  assert.ok(host.input(move(0,9)));
  assert.equal(host.lobby.stage,'setup');
  assert.ok(host.input(move(1,2)));
  const assignment=['MRC-4','OPS-1','MRC-0','MRC-1','OPS-2','MRC-2','OPS-3','MRC-3','OPS-4','OPS-0'];
  assert.deepEqual(seats(host),assignment);
  assert.equal(host.invite,undefined);
  assert.equal(host.lobby.players[0].role,'host');
  assert.equal(host.lobby.players[9].role,'guest');
  assert.equal(host.lobby.players[9].name,'Player 9');
  assert.ok(host.lobby.players.every(p=>!p.ready));
  assert.equal(actor(host,'OPS-0').hidden,true);
  assert.equal(actor(peers[9],'MRC-4').hidden,true);
  peers[9].input({type:'invite',slot:2});
  assert.equal(peers[9].error.code,'forbidden');
  peers[9].leave();
  peers[9]=open(resume(peers[9]));
  assert.equal(peers[9].welcome.seat,'OPS-0');
  assert.equal(peers[9].welcome.role,'guest');
  for (const p of peers) p.input(ready);
  advance(3000);
  for(const [i,p] of peers.entries()) {
    assert.equal(p.state.status,'playing');
    assert.equal(actor(p,assignment[i]).money,800);
    assert.equal(p.input({type:'input',seq:i+1,input:{yaw:i/10,buy:'ballistic_vest'}}),true);
  }
  advance(84);
  for(const [i,p] of peers.entries()) {
    assert.equal(p.state.ack,i+1);
    assert.equal(actor(p,assignment[i]).armor,100);
    assert.equal(actor(p,assignment[i]).yaw,i/10);
  }
  unavailable(host,move(9,1));
  assert.deepEqual(seats(host),assignment);
});

test('malformed packets, non-owners, read-only spectators and races cannot displace players',t=>{
  const {host,join,open,room,resume}=fixture(t);
  const first=join(1),second=join(2);
  host.input({type:'inviteSpectator'});
  const viewer=open({type:'watch',room,invite:host.spectator.invite});
  for (const value of ['1',null,undefined,1.5,Infinity,-1,4,true,{}])
    for (const command of [move(value,2),move(1,value),release(value)]) assert.equal(host.input(command),false);
  for (const command of [move(2,2),release(0),{type:'lobby',move:1},{type:'lobby',to:1},
    {...ready,...move(0,3)},{...release(2),to:3},{...move(0,3),name:'Owner'},{...release(2),team:'MRC'}])
    assert.equal(host.input(command),false);
  for (const command of [move(1,2),move(1,0),move(2,3),move(0,3),release(2)])
    unavailable(first,command);
  for (const command of [move(1,3),release(1)]) {
    assert.equal(viewer.input(command),true);
    assert.equal(viewer.error.code,'forbidden');
  }
  unavailable(host,release(2));
  unavailable(host,release(3));
  unavailable(host,move(3,2));
  second.leave();
  unavailable(first,release(2));
  unavailable(first,move(1,2));
  unavailable(host,move(1,2));
  unavailable(host,move(2,3));
  assert.deepEqual(seats(host),['OPS-0','MRC-0','OPS-1','MRC-1']);
  const back=open(resume(second));
  unavailable(host,release(2));
  assert.equal(back.input(ready),true);
  assert.equal(host.invite,undefined);
  assert.ok(host.input(move(2,3)));
  assert.equal(back.lobby.players[2].seat,'MRC-1');
  assert.equal(host.invite.slot,3);
  assert.ok(host.input(move(0,3)));
  assert.equal(host.lobby.players[0].seat,'OPS-1');
  assert.equal(actor(host,'OPS-1').money,800);
  assert.equal(actor(host,'OPS-0').human,false);
});

test('releasing a reserved guest immediately replaces only its link and revokes its old controller',t=>{
  const {host,join,open,advance,claim,deny,resume}=fixture(t,{ops:1,mrc:2,bots:false});
  let guest=join(1);
  const other=join(2);
  guest.input({...ready,name:'Barque'});
  guest.leave();
  assert.ok(host.input(release(1)));
  assert.equal(host.lobby.players[1].reserveMs,0);
  assert.equal(host.lobby.players[1].name,'');
  assert.equal(host.invite.slot,1);
  unavailable(host,release(1));
  deny(resume(guest),'invalidToken');
  const firstTicket=claim(host.invite);
  guest=open(firstTicket);
  for(const p of [host,guest,other]) p.input(ready);
  advance(3000);
  guest.input({type:'input',seq:11,input:{buy:'ballistic_vest'}});
  advance(84);
  assert.equal(actor(guest,'MRC-0').armor,100);
  guest.input({type:'input',seq:12,input:{forward:1,fire:true}});
  guest.leave();
  assert.equal(host.lobby.players[1].reserveMs,90_000);
  assert.ok(host.input(release(1)));
  assert.equal(host.lobby.players[1].reserveMs,0);
  assert.equal(guest.input({type:'input',seq:13,input:{fire:true}}),false);
  advance(84);
  assert.equal(actor(host,'MRC-0').human,false);
  deny(resume(guest),'invalidToken');
  deny(firstTicket,'invalidInvite');
  const replacement=open(claim(host.invite));
  assert.equal(replacement.state.status,'playing');
  assert.equal(replacement.state.ack,0);
  assert.equal(replacement.state.heldTicks,undefined);
  assert.equal(actor(replacement,'MRC-0').armor,100);
  assert.equal(replacement.welcome.seat,'MRC-0');
  assert.equal(replacement.lobby.players[1].name,'');
  assert.ok(replacement.input({type:'input',seq:1,input:{yaw:1.2}}));
  advance(84);
  assert.equal(replacement.state.ack,1);
  assert.equal(actor(replacement,'MRC-0').yaw,1.2);
  assert.ok(other.input({type:'input',seq:1,input:{yaw:1.5}}));
  unavailable(host,release(1));
  deny(claim(host.invite),'invalidInvite');
});

test('seat changes survive halftime and a released guest can be replaced at the rematch screen',t=>{
  const {host,join,open,advance,claim,deny,resume}=fixture(t,{ops:1,mrc:1,bots:true});
  const opponent=join(1);
  host.input({type:'lobby',operator:'c_squadron'});
  host.input(move(0,1));
  host.input({type:'lobby',operator:'free_rifles'});
  opponent.input({type:'lobby',operator:'navtac'});
  opponent.leave();
  host.input(ready);
  advance(3000);
  let swapped=false;
  for (let i=0;i<90_000 && host.lobby.stage==='playing';i++) {
    advance(84);
    if(!swapped && actor(host,'MRC-0').team==='OPS'){
      assert.deepEqual(host.lobby.players.map(p=>p.team),['OPS','MRC']);
      assert.equal(host.lobby.players[0].operator,'c_squadron');
      swapped=true;
    }
  }
  assert.ok(swapped);
  assert.equal(host.lobby.stage,'ended');
  assert.deepEqual(seats(host),['MRC-0','OPS-0']);
  assert.deepEqual(host.lobby.players.map(p=>p.operator),['free_rifles','gi_7']);
  unavailable(host,move(0,1));
  host.input({type:'invite',slot:1});
  const first=open(claim(host.invite));
  first.leave();
  host.input(release(1));
  deny(resume(first),'invalidToken');
  const next=open(claim(host.invite));
  assert.equal(next.welcome.seat,'OPS-0');
  next.input(ready);
  host.input(ready);
  advance(3000);
  assert.equal(host.restart.match,2);
  assert.equal(actor(host,'MRC-0').team,'MRC');
  assert.equal(host.lobby.players[0].operator,'free_rifles');
  assert.equal(actor(next,'OPS-0').team,'OPS');
});

test('legacy two-player presets do not accept custom roster commands',()=>{
  const rooms=createPrivateRooms({allowLobby:true});
  for(const mode of ['coop','versus']) {
    const host=rooms.connect({send(){}},{type:'create',mode,lobby:true});
    assert.equal(host.input(move(0,1)),false);
    assert.equal(host.input(release(1)),false);
    assert.equal(host.input({type:'lobby',team:'MRC'}),true);
  }
});

test('an intervening arrival cannot silently turn a move into a host swap or release a new reservation',t=>{
  const {host,join,open,resume}=fixture(t);
  const moveIntoVacancy={...move(0,1),revision:host.lobby.revision};
  const first=join(1);
  unavailable(host,moveIntoVacancy);
  assert.equal(host.lobby.players[1].seat,'MRC-0');
  assert.equal(first.input({...move(1,2),revision:'1'}),false);
  const swap={...move(0,1),revision:host.lobby.revision};
  first.input(ready);
  assert.ok(host.input(swap));
  assert.equal(host.lobby.players[1].seat,'OPS-0');
  first.leave();
  const prior={...release(1),revision:host.lobby.revision};
  const returned=open(resume(first));
  returned.leave();
  unavailable(host,prior);
  assert.ok(host.lobby.players[1].reserveMs>0);
  assert.ok(host.input({...release(1),revision:host.lobby.revision}));
  assert.equal(host.lobby.players[1].reserveMs,0);
});

test('voluntary exit follows the assigned slot across team swaps and keeps other guests live',t=>{
  const {host,join,advance,open,claim,deny,resume}=fixture(t,{ops:2,mrc:1,bots:false});
  const guest=join(1),other=join(2);
  host.input(move(0,1));
  guest.input({...ready,name:'Le visiteur'});
  other.input(ready);
  host.input(ready);
  advance(3000);
  assert.equal(host.lobby.stage,'playing');
  assert.equal(guest.input({type:'leave',slot:2}),false);
  assert.equal(guest.input({type:'leave'}),true);
  assert.equal(guest.closed.reason,'left');
  assert.equal(host.lobby.players[1].reserveMs,0);
  assert.equal(host.lobby.players[1].name,'');
  assert.equal(other.lobby.players[2].connected,true);
  advance(84);
  assert.equal(actor(host,'OPS-0').human,false);
  assert.equal(actor(host,'OPS-1').human,true);
  deny(resume(guest),'invalidToken');
  host.input({type:'invite',slot:1});
  const replacement=open(claim(host.invite));
  assert.equal(replacement.welcome.seat,'OPS-0');
  guest.leave();
  assert.equal(guest.input({type:'leave'}),false);
  assert.equal(host.lobby.players[1].connected,true);
  other.leave();
  assert.equal(host.lobby.players[2].reserveMs,90_000);
  assert.equal(open(resume(other)).welcome.slot,2);
});
